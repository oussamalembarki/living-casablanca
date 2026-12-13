#!/usr/bin/env python3
"""
fetch_casa_data.py  (Geofabrik edition)
=======================================
Build four clean GeoJSON layers for Casablanca from Geofabrik's static Morocco
OpenStreetMap extract -- no Overpass API involved.

    buildings.geojson  building polygons (height / building:levels preserved)
    water.geojson      Atlantic coastline, port basins/docks, water polygons
    roads.geojson      motorway / trunk / primary / secondary roads
    transit.geojson    railway=tram (Casa Tramway) and railway=rail (ONCF)

Setup (Windows, macOS, Linux -- prebuilt wheels, no compiler needed):

    pip install osmium

Usage:

    python fetch_casa_data.py                       # download (once) + export all layers
    python fetch_casa_data.py --layers roads transit
    python fetch_casa_data.py --refresh             # force a fresh download
    python fetch_casa_data.py --pbf C:\\maps\\morocco.osm.pbf   # use a file you already have
    python fetch_casa_data.py --out-dir C:\\gis\\data -v

How it works
------------
1. Downloads https://download.geofabrik.de/africa/morocco-latest.osm.pbf
   (about 230 MB) into ./cache with a progress bar, resumes interrupted
   downloads, verifies the MD5 published next to it, and reuses the cached
   file on later runs (use --refresh to update it).
2. Streams the file once with pyosmium (libosmium): node locations are cached,
   multipolygons are assembled into areas, and only features that touch the
   Casablanca bounding box are kept.
3. Converts to RFC 7946 GeoJSON with the same properties, filters and size
   guard for buildings as the earlier Overpass version, then prints the same
   summary table.

Bounding boxes are (South, West, North, East):
    city      [33.3500, -7.7500, 33.6500, -7.4500]
    downtown  [33.56,   -7.66,   33.62,   -7.58]   (all buildings kept here)

Buildings & the 15 MB budget
----------------------------
Every building in the downtown/port box is exported. Elsewhere in the city
only buildings with a ``height`` or ``building:levels`` tag are added. If the
file would exceed --max-building-mb the script degrades step by step (drop the
outer buildings, minimal tags, 5-decimal coordinates) until it fits.

Memory: expect roughly 1 GB of RAM while scanning the Morocco extract (node
location cache); the scan itself takes a few minutes.
"""

from __future__ import annotations

import argparse
import hashlib
import http.client
import json
import logging
import os
import re
import shutil
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Iterable, Union

try:  # pip install osmium
    import osmium
except ImportError:  # reported nicely in main(); keeps --help working
    osmium = None

# --------------------------------------------------------------------------- #
# Configuration
# --------------------------------------------------------------------------- #

# Bounding boxes as (South, West, North, East)
OUTER_BBOX = (33.3500, -7.7500, 33.6500, -7.4500)  # all of Casablanca
INNER_BBOX = (33.56, -7.66, 33.62, -7.58)          # dense downtown + port

GEOFABRIK_URL = "https://download.geofabrik.de/africa/morocco-latest.osm.pbf"
USER_AGENT = "casablanca-geojson-fetcher/2.0 (Geofabrik extract; python-urllib)"
CHUNK_SIZE = 1024 * 1024
DOWNLOAD_ATTEMPTS = 5

Coord = tuple
Ring = list
Mode = Union[str, Callable[[dict], str]]

log = logging.getLogger("casa")


class DownloadError(Exception):
    """The Geofabrik extract could not be downloaded or verified."""


# --------------------------------------------------------------------------- #
# Download: progress bar, resume, MD5 check, cache
# --------------------------------------------------------------------------- #

class ProgressBar:
    """Dependency-free console progress bar (ASCII only, safe for Windows consoles)."""

    def __init__(self, total: int, label: str, initial: int = 0) -> None:
        self.total = total
        self.label = label
        self.initial = initial
        self.done = initial
        self.start = time.monotonic()
        self.stream = sys.stderr
        self.tty = self.stream.isatty()
        self._last_draw = 0.0
        self._last_decile = -1

    def update(self, n: int) -> None:
        self.done += n
        now = time.monotonic()
        if self.done < self.total and now - self._last_draw < 0.1:
            return
        self._last_draw = now
        self._draw(now)

    def close(self) -> None:
        self._draw(time.monotonic(), final=True)
        if self.tty:
            self.stream.write("\n")
            self.stream.flush()

    @staticmethod
    def _mb(value: float) -> float:
        return value / 1_000_000

    def _line(self, now: float, width: int) -> str:
        elapsed = max(now - self.start, 1e-6)
        speed = (self.done - self.initial) / elapsed
        if not self.total:
            return f"{self.label}  {self._mb(self.done):7.1f} MB  {self._mb(speed):5.1f} MB/s"
        frac = min(self.done / self.total, 1.0)
        filled = int(width * frac)
        bar = "#" * filled + "-" * (width - filled)
        eta = int((self.total - self.done) / speed) if speed > 0 else 0
        return (f"{self.label} [{bar}] {frac * 100:5.1f}%  "
                f"{self._mb(self.done):6.1f}/{self._mb(self.total):.1f} MB  "
                f"{self._mb(speed):4.1f} MB/s  ETA {eta // 60}:{eta % 60:02d}")

    def _draw(self, now: float, final: bool = False) -> None:
        if self.tty:
            cols = shutil.get_terminal_size((100, 20)).columns
            width = max(10, min(30, cols - 75))
            line = self._line(now, width)
            self.stream.write("\r" + line[: cols - 1].ljust(cols - 1))
            self.stream.flush()
        elif self.total:  # piped / logged: one line per 10 %
            decile = int(min(self.done / self.total, 1.0) * 10)
            if decile != self._last_decile:
                self._last_decile = decile
                log.info(self._line(now, 20))


def _download_once(url: str, part: Path, meta: Path, label: str) -> None:
    """One (possibly resumed) download attempt into ``part``."""
    resume = part.stat().st_size if part.exists() else 0
    headers = {"User-Agent": USER_AGENT, "Accept-Encoding": "identity"}
    if resume:
        validator = meta.read_text().strip() if meta.exists() else ""
        if validator:  # If-Range: server sends the whole file if it changed meanwhile
            headers["Range"] = f"bytes={resume}-"
            headers["If-Range"] = validator
        else:
            resume = 0

    try:
        resp = urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=60)
    except urllib.error.HTTPError as exc:
        if exc.code == 416:  # range not satisfiable
            match = re.search(r"/(\d+)$", exc.headers.get("Content-Range", ""))
            if resume and match and int(match.group(1)) == resume:
                return  # the partial file is already complete
            part.unlink(missing_ok=True)
            meta.unlink(missing_ok=True)
            raise OSError("stale partial download discarded") from exc
        raise

    with resp:
        length = int(resp.headers.get("Content-Length") or 0)
        if resp.status == 206:
            mode, initial, total = "ab", resume, resume + length
        else:  # fresh start (or the server ignored/refused the Range request)
            mode, initial, total = "wb", 0, length
            meta.write_text(resp.headers.get("ETag") or resp.headers.get("Last-Modified") or "")
        bar = ProgressBar(total, label, initial)
        with open(part, mode) as out:
            while True:
                chunk = resp.read(CHUNK_SIZE)
                if not chunk:
                    break
                out.write(chunk)
                bar.update(len(chunk))
        bar.close()

    if total and part.stat().st_size != total:
        raise http.client.IncompleteRead(b"", total - part.stat().st_size)


def download_file(url: str, dest: Path) -> None:
    """Download ``url`` to ``dest`` (atomic rename), resuming after network errors."""
    part = dest.with_name(dest.name + ".part")
    meta = dest.with_name(dest.name + ".part.meta")
    for attempt in range(1, DOWNLOAD_ATTEMPTS + 1):
        try:
            _download_once(url, part, meta, f"Downloading {dest.name}")
            os.replace(part, dest)
            meta.unlink(missing_ok=True)
            return
        except urllib.error.HTTPError as exc:
            if exc.code in (400, 401, 403, 404, 410):
                raise DownloadError(f"HTTP {exc.code} for {url}") from exc
            error: Exception = exc
        except (OSError, http.client.HTTPException) as exc:
            error = exc
        if attempt == DOWNLOAD_ATTEMPTS:
            raise DownloadError(f"download failed after {attempt} attempts: {error}") from error
        delay = min(60, 3 * 2 ** (attempt - 1))
        log.warning("Download interrupted (%s). Resuming in %ds (attempt %d/%d)...",
                    error, delay, attempt + 1, DOWNLOAD_ATTEMPTS)
        time.sleep(delay)


def fetch_expected_md5(url: str) -> str | None:
    """Geofabrik publishes '<file>.md5' next to every extract."""
    try:
        req = urllib.request.Request(url + ".md5", headers={"User-Agent": USER_AGENT})
        with urllib.request.urlopen(req, timeout=30) as resp:
            text = resp.read(512).decode("utf-8", "replace")
    except (OSError, http.client.HTTPException):
        return None
    match = re.match(r"\s*([0-9a-fA-F]{32})\b", text)
    return match.group(1).lower() if match else None


def file_md5(path: Path) -> str:
    digest = hashlib.md5()
    bar = ProgressBar(path.stat().st_size, "Verifying MD5 ")
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(CHUNK_SIZE), b""):
            digest.update(chunk)
            bar.update(len(chunk))
    bar.close()
    return digest.hexdigest()


def ensure_pbf(args: argparse.Namespace) -> Path:
    """Return a local .osm.pbf, downloading it only when it is not cached."""
    if args.pbf:
        if not args.pbf.is_file():
            raise DownloadError(f"--pbf file not found: {args.pbf}")
        log.info("Using local file %s (%.0f MB)", args.pbf, args.pbf.stat().st_size / 1e6)
        return args.pbf

    args.cache_dir.mkdir(parents=True, exist_ok=True)
    name = Path(urllib.parse.urlparse(args.url).path).name or "extract.osm.pbf"
    dest = args.cache_dir / name

    if dest.exists() and not args.refresh:
        age_days = (time.time() - dest.stat().st_mtime) / 86400
        log.info("Using cached %s (%.0f MB, downloaded %.1f days ago). "
                 "Pass --refresh to download it again.", dest, dest.stat().st_size / 1e6, age_days)
        return dest

    log.info("Downloading %s", args.url)
    download_file(args.url, dest)

    expected = fetch_expected_md5(args.url)
    if expected is None:
        log.warning("No .md5 file available; skipping integrity check.")
    elif file_md5(dest) != expected:
        dest.unlink(missing_ok=True)
        raise DownloadError(
            "MD5 mismatch (the '-latest' file may have been replaced during the download). "
            "The bad file was deleted; run the script again."
        )
    else:
        log.info("MD5 verified (%s).", expected)
    log.info("Saved %s (%.0f MB)", dest, dest.stat().st_size / 1e6)
    return dest


# --------------------------------------------------------------------------- #
# Bounding-box tests
# --------------------------------------------------------------------------- #

def _segment_hits_rect(x1: float, y1: float, x2: float, y2: float,
                       west: float, south: float, east: float, north: float) -> bool:
    """Liang-Barsky: does the segment touch the rectangle?"""
    dx, dy = x2 - x1, y2 - y1
    t0, t1 = 0.0, 1.0
    for p, q in ((-dx, x1 - west), (dx, east - x1), (-dy, y1 - south), (dy, north - y1)):
        if p == 0:
            if q < 0:
                return False
            continue
        r = q / p
        if p < 0:
            if r > t1:
                return False
            t0 = max(t0, r)
        else:
            if r < t0:
                return False
            t1 = min(t1, r)
    return True


def touches_bbox(coords: list[Coord], bbox: tuple, closed: bool = False) -> bool:
    """True if a line/ring (lon, lat points) intersects ``bbox`` = (S, W, N, E).

    Mirrors what an Overpass bbox query returns: a vertex inside, a segment
    crossing the box, or (for polygons) the box lying entirely inside the ring.
    """
    south, west, north, east = bbox
    xs = [c[0] for c in coords]
    ys = [c[1] for c in coords]
    if max(xs) < west or min(xs) > east or max(ys) < south or min(ys) > north:
        return False
    for x, y in coords:
        if west <= x <= east and south <= y <= north:
            return True
    for (x1, y1), (x2, y2) in zip(coords, coords[1:]):
        if _segment_hits_rect(x1, y1, x2, y2, west, south, east, north):
            return True
    return closed and _point_in_ring((west, south), coords)


# --------------------------------------------------------------------------- #
# Geometry -> GeoJSON (works on Overpass-style element dicts)
# --------------------------------------------------------------------------- #

def _round_points(geometry: Iterable | None, precision: int) -> list[Coord]:
    pts: list[Coord] = []
    for p in geometry or []:
        if not p:
            continue
        lon, lat = (p["lon"], p["lat"]) if isinstance(p, dict) else p
        c = (round(lon, precision), round(lat, precision))
        if not pts or pts[-1] != c:  # drop consecutive duplicates
            pts.append(c)
    return pts


def _signed_area(ring: Ring) -> float:
    return sum(x1 * y2 - x2 * y1 for (x1, y1), (x2, y2) in zip(ring, ring[1:])) / 2.0


def _orient(ring: Ring, ccw: bool) -> Ring:
    """RFC 7946: exterior rings counter-clockwise, holes clockwise."""
    area = _signed_area(ring)
    if (area > 0) != ccw and area != 0:
        return ring[::-1]
    return ring


def _point_in_ring(pt: Coord, ring: Ring) -> bool:
    x, y = pt
    inside = False
    for (x1, y1), (x2, y2) in zip(ring, ring[1:]):
        if (y1 > y) != (y2 > y):
            x_cross = x1 + (y - y1) * (x2 - x1) / (y2 - y1)
            if x < x_cross:
                inside = not inside
    return inside


def _ring_inside(inner: Ring, outer: Ring) -> bool:
    votes = sum(_point_in_ring(p, outer) for p in inner[:-1])
    return votes * 2 > len(inner) - 1


def _stitch_rings(segments: list[list[Coord]]) -> list[Ring]:
    """Join fragments end-to-end into closed rings (already-closed rings pass through)."""
    pool = [list(s) for s in segments if len(s) >= 2]
    rings: list[Ring] = []
    while pool:
        current = pool.pop()
        while current[0] != current[-1]:
            for i, seg in enumerate(pool):
                if seg[0] == current[-1]:
                    current = current + seg[1:]
                elif seg[-1] == current[-1]:
                    current = current + seg[::-1][1:]
                elif seg[-1] == current[0]:
                    current = seg + current[1:]
                elif seg[0] == current[0]:
                    current = seg[::-1] + current[1:]
                else:
                    continue
                pool.pop(i)
                break
            else:
                break
        if len(current) >= 4 and current[0] == current[-1]:
            rings.append(current)
    return rings


def way_geometry(el: dict, precision: int, mode: str) -> dict | None:
    pts = _round_points(el.get("geometry"), precision)
    if mode == "polygon":
        if len(pts) < 4 or pts[0] != pts[-1]:
            return None
        return {"type": "Polygon", "coordinates": [_orient(pts, ccw=True)]}
    if len(pts) < 2:
        return None
    return {"type": "LineString", "coordinates": pts}


def relation_geometry(el: dict, precision: int) -> dict | None:
    outer_parts: list[list[Coord]] = []
    inner_parts: list[list[Coord]] = []
    for member in el.get("members", []):
        if member.get("type") != "way":
            continue
        pts = _round_points(member.get("geometry"), precision)
        if len(pts) < 2:
            continue
        (inner_parts if member.get("role") == "inner" else outer_parts).append(pts)

    outers = [_orient(r, ccw=True) for r in _stitch_rings(outer_parts)]
    inners = [_orient(r, ccw=False) for r in _stitch_rings(inner_parts)]
    if not outers:
        return None

    polygons: list[list[Ring]] = [[o] for o in outers]
    for hole in inners:
        containing = [i for i, o in enumerate(outers) if _ring_inside(hole, o)]
        if containing:
            best = min(containing, key=lambda i: abs(_signed_area(outers[i])))
            polygons[best].append(hole)

    if len(polygons) == 1:
        return {"type": "Polygon", "coordinates": polygons[0]}
    return {"type": "MultiPolygon", "coordinates": polygons}


def convert_elements(
    elements: Iterable[dict],
    *,
    mode: Mode,
    keep: list[str],
    precision: int,
    extra: Callable[[dict], dict] | None = None,
    accept: Callable[[dict], bool] | None = None,
) -> tuple[list[dict], Counter]:
    """Convert element dicts to GeoJSON features with whitelisted properties."""
    features: list[dict] = []
    skipped: Counter = Counter()
    seen: set[tuple] = set()

    for el in elements:
        etype = el.get("type")
        if etype not in ("way", "relation"):
            continue
        key = (etype, el.get("id"))
        if key in seen:
            skipped["duplicate"] += 1
            continue
        seen.add(key)

        tags = el.get("tags") or {}
        if accept and not accept(tags):
            skipped["not a target feature"] += 1
            continue
        geom_mode = mode(tags) if callable(mode) else mode
        if etype == "way":
            geometry = way_geometry(el, precision, geom_mode)
        else:
            geometry = relation_geometry(el, precision) if geom_mode == "polygon" else None
        if geometry is None:
            skipped["bad/unclosed geometry"] += 1
            continue

        props = {k: tags[k] for k in keep if k in tags}
        if extra:
            props.update(extra(tags))
        features.append({
            "type": "Feature",
            "id": f"{etype}/{el['id']}",
            "properties": props,
            "geometry": geometry,
        })
    return features, skipped


def dedupe(elements: Iterable[dict]) -> list[dict]:
    seen: set[tuple] = set()
    out = []
    for el in elements:
        key = (el.get("type"), el.get("id"))
        if key not in seen:
            seen.add(key)
            out.append(el)
    return out


# --------------------------------------------------------------------------- #
# Serialisation helpers
# --------------------------------------------------------------------------- #

def serialize(features: list[dict], name: str) -> str:
    fc = {"type": "FeatureCollection", "name": name, "features": features}
    return json.dumps(fc, separators=(",", ":"), ensure_ascii=False)


def write_atomic(path: Path, text: str) -> int:
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)
    return path.stat().st_size


def _result(filename: str, features: list[dict], size: int, skipped: Counter, notes: list[str]) -> dict:
    return {
        "file": filename,
        "features": len(features),
        "bytes": size,
        "geoms": Counter(f["geometry"]["type"] for f in features),
        "skipped": skipped,
        "notes": notes,
    }


# --------------------------------------------------------------------------- #
# Layer definitions (tags, properties)
# --------------------------------------------------------------------------- #

BUILDING_KEEP_FULL = [
    "building", "height", "building:levels", "min_height", "building:min_level",
    "roof:shape", "roof:height", "roof:levels", "name",
]
BUILDING_KEEP_MINIMAL = ["building", "height", "building:levels", "min_height"]
WATER_KEEP = ["natural", "water", "waterway", "landuse", "harbour", "name"]
ROAD_KEEP = [
    "highway", "name", "name:ar", "name:fr", "ref", "oneway", "lanes",
    "maxspeed", "bridge", "tunnel", "surface", "junction",
]
TRANSIT_KEEP = [
    "railway", "name", "ref", "operator", "service", "usage",
    "electrified", "gauge", "bridge", "tunnel",
]
ROAD_CLASSES = ("motorway", "trunk", "primary", "secondary")

# Tags worth keeping in memory while scanning the whole country.
RELEVANT_KEYS = set(
    BUILDING_KEEP_FULL + WATER_KEEP + ROAD_KEEP + TRANSIT_KEEP
    + ["building", "natural", "landuse", "waterway", "highway", "railway", "water"]
)


def _is_building(tags: dict) -> bool:
    return tags.get("building") not in (None, "no")


def _is_water_area(tags: dict) -> bool:
    return (
        tags.get("natural") in ("water", "bay")
        or tags.get("landuse") == "basin"
        or tags.get("waterway") in ("dock", "riverbank")
    )


def _is_water(tags: dict) -> bool:
    return tags.get("natural") == "coastline" or _is_water_area(tags)


# --------------------------------------------------------------------------- #
# Extraction from the .osm.pbf (pyosmium)
# --------------------------------------------------------------------------- #

@dataclass
class Extract:
    buildings_inner: list[dict] = field(default_factory=list)  # every building downtown
    buildings_outer: list[dict] = field(default_factory=list)  # tagged buildings elsewhere
    water: list[dict] = field(default_factory=list)
    roads: list[dict] = field(default_factory=list)
    transit: list[dict] = field(default_factory=list)
    stats: Counter = field(default_factory=Counter)


def _tags(obj) -> dict:
    return {t.k: t.v for t in obj.tags if t.k in RELEVANT_KEYS}


def _coords(node_refs) -> list[Coord]:
    return [(n.lon, n.lat) for n in node_refs]  # raises InvalidLocationError if a node is missing


def _handle_area(obj, ex: Extract, want: set[str]) -> None:
    tags = obj.tags
    is_b = "buildings" in want and _is_building(tags)
    is_w = "water" in want and _is_water_area(tags)
    if not (is_b or is_w):
        return

    outers: list[list[Coord]] = []
    inners: list[list[Coord]] = []
    for outer in obj.outer_rings():
        outers.append(_coords(outer))
        inners.extend(_coords(inner) for inner in obj.inner_rings(outer))
    if not outers or not any(touches_bbox(r, OUTER_BBOX, closed=True) for r in outers):
        return

    kept = _tags(obj)
    if obj.from_way():
        element = {"type": "way", "id": obj.orig_id(), "tags": kept, "geometry": outers[0]}
    else:
        members = [{"type": "way", "role": "outer", "geometry": r} for r in outers]
        members += [{"type": "way", "role": "inner", "geometry": r} for r in inners]
        element = {"type": "relation", "id": obj.orig_id(), "tags": kept, "members": members}

    if is_b:
        if any(touches_bbox(r, INNER_BBOX, closed=True) for r in outers):
            ex.buildings_inner.append(element)
        elif "height" in kept or "building:levels" in kept:
            ex.buildings_outer.append(element)
    if is_w:
        ex.water.append(element)


def _handle_way(obj, ex: Extract, want: set[str], road_classes: set[str]) -> None:
    tags = obj.tags
    if "water" in want and tags.get("natural") == "coastline":
        target = ex.water
    elif "roads" in want and tags.get("highway") in road_classes:
        target = ex.roads
    elif "transit" in want and tags.get("railway") in ("tram", "rail"):
        target = ex.transit
    else:
        return  # (closed buildings/water come through _handle_area)
    coords = _coords(obj.nodes)
    if len(coords) < 2 or not touches_bbox(coords, OUTER_BBOX):
        return
    target.append({"type": "way", "id": obj.id, "tags": _tags(obj), "geometry": coords})


def extract_features(pbf: Path, layers: list[str], include_links: bool) -> Extract:
    """Scan the PBF once and collect everything that touches the city bbox."""
    want = set(layers)
    road_classes = set(ROAD_CLASSES)
    if include_links:
        road_classes |= {f"{c}_link" for c in ROAD_CLASSES}

    keys: set[str] = set()
    area_keys: set[str] = set()
    if "buildings" in want:
        keys.add("building"); area_keys.add("building")
    if "water" in want:
        keys |= {"natural", "landuse", "waterway"}; area_keys |= {"natural", "landuse", "waterway"}
    if "roads" in want:
        keys.add("highway")
    if "transit" in want:
        keys.add("railway")

    processor = osmium.FileProcessor(str(pbf))
    if area_keys:  # multipolygon assembly needs a first pass over all relations
        processor = processor.with_areas(osmium.filter.KeyFilter(*sorted(area_keys)))
    else:
        processor = processor.with_locations()
    processor = processor.with_filter(osmium.filter.KeyFilter(*sorted(keys)))

    log.info("Scanning %s (a few minutes for the full Morocco extract; ~1 GB RAM)...", pbf.name)
    ex = Extract()
    started = last_report = time.monotonic()
    seen = 0
    for obj in processor:
        seen += 1
        if seen % 100_000 == 0 and time.monotonic() - last_report > 15:
            last_report = time.monotonic()
            log.info("  ... %s tagged objects scanned, %s kept (%.0fs)", f"{seen:,}",
                     f"{len(ex.buildings_inner) + len(ex.buildings_outer) + len(ex.water) + len(ex.roads) + len(ex.transit):,}",
                     last_report - started)
        try:
            if obj.is_area():
                _handle_area(obj, ex, want)
            elif obj.is_way():
                _handle_way(obj, ex, want, road_classes)
        except osmium.InvalidLocationError:
            ex.stats["incomplete geometry (nodes missing from extract)"] += 1

    log.info("Scan finished in %.0fs: %s tagged objects examined.", time.monotonic() - started, f"{seen:,}")
    return ex


# --------------------------------------------------------------------------- #
# Layer: buildings
# --------------------------------------------------------------------------- #

_NUMBER = re.compile(r"^\s*(-?\d+(?:[.,]\d+)?)\s*(?:m|meters?|metres?)?\s*$", re.I)


def _to_number(value: str | None) -> float | None:
    if not value:
        return None
    match = _NUMBER.match(value)
    return float(match.group(1).replace(",", ".")) if match else None


def _building_extra(tags: dict) -> dict:
    """Add parsed numeric helpers next to the raw tags (which stay untouched)."""
    extra = {}
    h = _to_number(tags.get("height"))
    if h is not None:
        extra["height_m"] = h
    lv = _to_number(tags.get("building:levels"))
    if lv is not None:
        extra["levels"] = int(lv) if lv == int(lv) else lv
    return extra


def build_buildings(ex: Extract, args: argparse.Namespace, out_dir: Path) -> dict:
    inner_els, outer_els = dedupe(ex.buildings_inner), dedupe(ex.buildings_outer)
    limit = int(args.max_building_mb * 1_000_000)
    p = args.precision
    steps = [
        ("downtown (all) + tagged elsewhere", True, BUILDING_KEEP_FULL, p),
        ("downtown only", False, BUILDING_KEEP_FULL, p),
        ("downtown only, minimal tags", False, BUILDING_KEEP_MINIMAL, p),
        ("downtown only, minimal tags, 5-decimal coords", False, BUILDING_KEEP_MINIMAL, min(p, 5)),
    ]

    notes: list[str] = []
    features: list[dict] = []
    skipped: Counter = Counter()
    payload = ""
    for desc, with_outer, keep, precision in steps:
        elements = inner_els + (outer_els if with_outer else [])
        features, skipped = convert_elements(
            elements, mode="polygon", keep=keep, precision=precision,
            extra=_building_extra, accept=_is_building,
        )
        payload = serialize(features, "buildings")
        size = len(payload.encode("utf-8"))
        log.info("[buildings] strategy '%s': %d features, %.2f MB", desc, len(features), size / 1e6)
        if size <= limit:
            notes.append(f"strategy: {desc}")
            break
        log.warning("[buildings] %.2f MB exceeds the %.1f MB budget; degrading...",
                    size / 1e6, args.max_building_mb)
    else:
        notes.append(f"WARNING: still above {args.max_building_mb} MB after all reductions")
        log.warning("[buildings] could not get under the size budget")

    with_h = sum(1 for f in features if "height" in f["properties"])
    with_l = sum(1 for f in features if "building:levels" in f["properties"])
    notes.append(f"with height tag: {with_h:,} | with building:levels tag: {with_l:,}")
    size = write_atomic(out_dir / "buildings.geojson", payload)
    return _result("buildings.geojson", features, size, skipped, notes)


# --------------------------------------------------------------------------- #
# Layer: water
# --------------------------------------------------------------------------- #

def _water_mode(tags: dict) -> str:
    return "line" if tags.get("natural") == "coastline" else "polygon"


def _water_kind(tags: dict) -> dict:
    if tags.get("natural") == "coastline":
        kind = "coastline"
    elif tags.get("waterway") == "dock":
        kind = "dock"
    elif tags.get("landuse") == "basin" or tags.get("water") in ("basin", "harbour"):
        kind = "basin"
    elif tags.get("waterway") == "riverbank":
        kind = "riverbank"
    else:
        kind = "water"
    return {"kind": kind}


def build_water(ex: Extract, args: argparse.Namespace, out_dir: Path) -> dict:
    features, skipped = convert_elements(
        dedupe(ex.water), mode=_water_mode, keep=WATER_KEEP, precision=args.precision,
        extra=_water_kind, accept=_is_water,
    )
    kinds = Counter(f["properties"]["kind"] for f in features)
    notes = ["kinds: " + ", ".join(f"{k}={v:,}" for k, v in sorted(kinds.items()))]
    size = write_atomic(out_dir / "water.geojson", serialize(features, "water"))
    return _result("water.geojson", features, size, skipped, notes)


# --------------------------------------------------------------------------- #
# Layer: roads
# --------------------------------------------------------------------------- #

def build_roads(ex: Extract, args: argparse.Namespace, out_dir: Path) -> dict:
    allowed = set(ROAD_CLASSES)
    if args.include_links:
        allowed |= {f"{c}_link" for c in ROAD_CLASSES}
    features, skipped = convert_elements(
        dedupe(ex.roads), mode="line", keep=ROAD_KEEP, precision=args.precision,
        accept=lambda tags: tags.get("highway") in allowed,
    )
    by_class = Counter(f["properties"].get("highway", "?") for f in features)
    notes = ["by class: " + ", ".join(f"{k}={v:,}" for k, v in sorted(by_class.items()))]
    size = write_atomic(out_dir / "roads.geojson", serialize(features, "roads"))
    return _result("roads.geojson", features, size, skipped, notes)


# --------------------------------------------------------------------------- #
# Layer: transit
# --------------------------------------------------------------------------- #

def build_transit(ex: Extract, args: argparse.Namespace, out_dir: Path) -> dict:
    features, skipped = convert_elements(
        dedupe(ex.transit), mode="line", keep=TRANSIT_KEEP, precision=args.precision,
        accept=lambda tags: tags.get("railway") in ("tram", "rail"),
    )
    by_type = Counter(f["properties"].get("railway", "?") for f in features)
    notes = ["by type: " + ", ".join(f"{k}={v:,}" for k, v in sorted(by_type.items()))]
    size = write_atomic(out_dir / "transit.geojson", serialize(features, "transit"))
    return _result("transit.geojson", features, size, skipped, notes)


LAYERS: dict[str, Callable[[Extract, argparse.Namespace, Path], dict]] = {
    "buildings": build_buildings,
    "water": build_water,
    "roads": build_roads,
    "transit": build_transit,
}


# --------------------------------------------------------------------------- #
# CLI
# --------------------------------------------------------------------------- #

def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    here = Path(__file__).resolve().parent
    ap = argparse.ArgumentParser(
        description="Export Casablanca GeoJSON layers from Geofabrik's Morocco OSM extract.",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    ap.add_argument("--out-dir", type=Path, default=here / "data", help="output folder")
    ap.add_argument("--cache-dir", type=Path, default=here / "cache",
                    help="where the downloaded .osm.pbf is kept")
    ap.add_argument("--url", default=GEOFABRIK_URL, help="extract to download")
    ap.add_argument("--pbf", type=Path,
                    help="use this local .osm.pbf instead of downloading anything")
    ap.add_argument("--refresh", action="store_true",
                    help="download again even if a cached copy exists")
    ap.add_argument("--layers", nargs="+", choices=list(LAYERS), default=list(LAYERS),
                    help="which layers to export")
    ap.add_argument("--precision", type=int, default=6,
                    help="coordinate decimals (6 is about 0.1 m)")
    ap.add_argument("--max-building-mb", type=float, default=15.0,
                    help="size budget for buildings.geojson")
    ap.add_argument("--include-links", action="store_true",
                    help="also include *_link slip roads (motorway_link, ...)")
    ap.add_argument("-v", "--verbose", action="store_true")
    return ap.parse_args(argv)


def _contains(outer: tuple, inner: tuple) -> bool:
    return outer[0] <= inner[0] and outer[1] <= inner[1] and outer[2] >= inner[2] and outer[3] >= inner[3]


def log_summary(results: list[dict], failures: list[str], out_dir: Path, extra: list[str]) -> None:
    log.info("=" * 68)
    log.info("SUMMARY  (output: %s)", out_dir)
    log.info("=" * 68)
    for line in extra:
        log.info("%s", line)
    total_features = total_bytes = 0
    for r in results:
        total_features += r["features"]
        total_bytes += r["bytes"]
        geoms = ", ".join(f"{k}={v:,}" for k, v in sorted(r["geoms"].items())) or "-"
        log.info("%-18s %9s features  %7.2f MB  [%s]",
                 r["file"], f"{r['features']:,}", r["bytes"] / 1e6, geoms)
        for note in r["notes"]:
            log.info("    %s", note)
        if r["skipped"]:
            log.info("    skipped: %s", ", ".join(f"{k}={v:,}" for k, v in r["skipped"].items()))
    log.info("-" * 68)
    log.info("%-18s %9s features  %7.2f MB", "TOTAL", f"{total_features:,}", total_bytes / 1e6)
    for layer in failures:
        log.error("FAILED layer: %s", layer)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.INFO,
        format="%(asctime)s %(levelname)-7s %(message)s",
        datefmt="%H:%M:%S",
    )
    if osmium is None:
        log.error("The 'osmium' package is missing. Install it with:  pip install osmium")
        return 2
    if not _contains(OUTER_BBOX, INNER_BBOX):
        log.error("INNER_BBOX must lie inside OUTER_BBOX")
        return 2

    try:
        pbf = ensure_pbf(args)
    except DownloadError as exc:
        log.error("%s", exc)
        return 1
    except KeyboardInterrupt:
        log.error("Interrupted. Re-run to resume the download.")
        return 130

    args.out_dir.mkdir(parents=True, exist_ok=True)
    try:
        ex = extract_features(pbf, args.layers, args.include_links)
    except RuntimeError as exc:  # corrupt / unreadable PBF
        log.error("Could not read %s: %s (delete it or use --refresh)", pbf, exc)
        return 1

    results: list[dict] = []
    failures: list[str] = []
    for name in args.layers:
        log.info("--- %s ---", name)
        try:
            results.append(LAYERS[name](ex, args, args.out_dir))
        except OSError as exc:
            log.error("Could not write layer '%s': %s", name, exc)
            failures.append(name)

    extra = [f"source: {pbf} ({pbf.stat().st_size / 1e6:.0f} MB)"]
    extra += [f"scan note: {k} = {v:,}" for k, v in ex.stats.items()]
    log_summary(results, failures, args.out_dir, extra)
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
