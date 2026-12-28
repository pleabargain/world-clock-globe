"""Builds docs/world.bin and docs/land.png from GeoNames, tzdata and Natural Earth.

Usage: python -I tools/build_data.py DATA_DIR OUT_DIR

DATA_DIR holds cities15000.zip, countryInfo.txt, admin1CodesASCII.txt,
ne_50m_land.geojson, ne_50m_lakes.geojson and tz/tzdata/zoneinfo (from the tzdata wheel).

world.bin layout (little endian). Header, 64 bytes:
   0  magic "WCG1"
   4  u32 city_count      8  u32 cities_off     (24-byte records)
  12  u32 zone_count     16  u32 zones_off      (16-byte records)
  20  u32 country_count  24  u32 countries_off  (12-byte records)
  28  u32 admin_count    32  u32 admins_off     (8-byte records)
  36  u32 strings_off    40  u32 strings_len
  44  u32 blobs_off      48  u32 blobs_len
City:    i32 lat*1e5, i32 lon*1e5, u32 population, u32 str (name then key),
         u8 name_len, u8 key_len, u16 zone, u8 country, u8 flags, u16 admin
Zone:    u32 str, u32 name_len, u32 blob, u32 tzif_len
Country: u32 str (name then key), u16 name_len, u16 key_len, 2 bytes ISO code, u16 capital city (0xFFFF none)
Admin:   u32 str (name then key), u16 name_len, u16 key_len
Cities are sorted by population, largest first. flags: 1 national capital, 2 regional capital.
String offsets count from strings_off, TZif offsets from blobs_off.
"""
import io
import json
import os
import re
import struct
import sys
import unicodedata
import zipfile

from PIL import Image, ImageDraw


def key_of(s):
    s = unicodedata.normalize("NFKD", s)
    s = "".join(c for c in s if not unicodedata.combining(c)).lower()
    s = s.replace("'", "").replace("\u2019", "")
    return re.sub(r"[^a-z0-9]+", " ", s).strip()


COUNTRY_ALIASES = {
    "US": ["usa", "united states of america", "america"],
    "GB": ["uk", "britain", "great britain"],
    "AE": ["uae"],
    "KR": ["south korea", "korea"],
    "KP": ["north korea"],
    "RU": ["russia"],
    "CZ": ["czech republic"],
    "NL": ["holland"],
    "CI": ["cote d ivoire"],
}


def main(data, out):
    strings = bytearray()

    def add_str(*parts):
        off = len(strings)
        for p in parts:
            strings.extend(p)
        return off

    # Countries
    countries, cc_index = [], {}
    for line in open(os.path.join(data, "countryInfo.txt"), encoding="utf-8"):
        if line.startswith("#"):
            continue
        f = line.rstrip("\n").split("\t")
        if len(f) < 5:
            continue
        cc_index[f[0]] = len(countries)
        countries.append((f[0], f[4]))
    assert len(countries) < 255

    # Regions (admin1)
    admins, admin_index = [], {}
    for line in open(os.path.join(data, "admin1CodesASCII.txt"), encoding="utf-8"):
        f = line.rstrip("\n").split("\t")
        admin_index[f[0]] = len(admins)
        admins.append((f[1], f[2]))
    assert len(admins) < 0xFFFF

    # Cities
    rows = []
    z = zipfile.ZipFile(os.path.join(data, "cities15000.zip"))
    for line in io.TextIOWrapper(z.open("cities15000.txt"), encoding="utf-8"):
        f = line.rstrip("\n").split("\t")
        rows.append(f)
    rows.sort(key=lambda f: -int(f[14] or 0))

    zone_names = sorted({f[17] for f in rows} | {"UTC", "Etc/UTC"})
    zone_index = {n: i for i, n in enumerate(zone_names)}

    cities = bytearray()
    capital_of = {}
    for i, f in enumerate(rows):
        name = f[1].encode("utf-8")[:255]
        while True:
            try:
                name.decode("utf-8")
                break
            except UnicodeDecodeError:
                name = name[:-1]
        key = (key_of(f[1]) or key_of(f[2])).encode("ascii")[:255]
        flags = (1 if f[7] == "PPLC" else 0) | (2 if f[7] == "PPLA" else 0)
        if f[7] == "PPLC" and f[8] not in capital_of:
            capital_of[f[8]] = i
        cities += struct.pack(
            "<iiIIBBHBBH",
            round(float(f[4]) * 1e5), round(float(f[5]) * 1e5), int(f[14] or 0),
            add_str(name, key), len(name), len(key), zone_index[f[17]],
            cc_index.get(f[8], 255), flags, admin_index.get(f"{f[8]}.{f[10]}", 0xFFFF),
        )

    country_recs = bytearray()
    for cc, name in countries:
        keys = [key_of(name)] + COUNTRY_ALIASES.get(cc, [])
        k = "|".join(keys).encode("ascii")
        n = name.encode("utf-8")
        country_recs += struct.pack("<IHH2sH", add_str(n, k), len(n), len(k), cc.encode("ascii"), capital_of.get(cc, 0xFFFF))

    admin_recs = bytearray()
    for name, ascii_name in admins:
        n, k = name.encode("utf-8"), key_of(ascii_name).encode("ascii")
        admin_recs += struct.pack("<IHH", add_str(n, k), len(n), len(k))

    zoneinfo = os.path.join(data, "tz", "tzdata", "zoneinfo")
    blobs, zone_recs = bytearray(), bytearray()
    for n in zone_names:
        tzif = open(os.path.join(zoneinfo, *n.split("/")), "rb").read()
        nb = n.encode("ascii")
        zone_recs += struct.pack("<IIII", add_str(nb), len(nb), len(blobs), len(tzif))
        blobs += tzif

    def pad4(b):
        while len(b) % 4:
            b.append(0)
        return b

    sections = [pad4(cities), pad4(zone_recs), pad4(country_recs), pad4(admin_recs), pad4(strings), pad4(blobs)]
    offs, pos = [], 64
    for s in sections:
        offs.append(pos)
        pos += len(s)
    header = struct.pack(
        "<4s12I", b"WCG1",
        len(rows), offs[0], len(zone_names), offs[1], len(countries), offs[2],
        len(admins), offs[3], offs[4], len(strings), offs[5], len(blobs),
    ).ljust(64, b"\0")
    with open(os.path.join(out, "world.bin"), "wb") as fh:
        fh.write(header)
        for s in sections:
            fh.write(s)
    write_json(os.path.join(out, "world.bin"), os.path.join(out, "world.json"))
    print(f"world.bin: {pos} bytes, {len(rows)} cities, {len(zone_names)} zones, "
          f"{len(countries)} countries, {len(admins)} regions")

    # Land mask: 4096x2048 polygons, averaged down to 2048x1024 for soft coastlines.
    W, H = 4096, 2048
    img = Image.new("L", (W, H), 0)
    d = ImageDraw.Draw(img)

    def draw(path, fill):
        for feat in json.load(open(os.path.join(data, path), encoding="utf-8"))["features"]:
            g = feat["geometry"]
            polys = g["coordinates"] if g["type"] == "MultiPolygon" else [g["coordinates"]]
            for poly in polys:
                for ri, ring in enumerate(poly):
                    pts = [((lon + 180) / 360 * W, (90 - lat) / 180 * H) for lon, lat in ring]
                    d.polygon(pts, fill=fill if ri == 0 else 255 - fill)

    draw("ne_50m_land.geojson", 255)
    draw("ne_50m_lakes.geojson", 0)
    img = img.resize((W // 2, H // 2), Image.BOX)
    img.save(os.path.join(out, "land.png"), optimize=True)
    print(f"land.png: {os.path.getsize(os.path.join(out, 'land.png'))} bytes")


def write_json(bin_path, json_path, chunk=65536):
    """world.json: world.bin as a JSON array of base64 chunks, one per line, for hosts that
    serve only text data files to a page."""
    import base64
    data = open(bin_path, "rb").read()
    parts = [json.dumps(base64.b64encode(data[i:i + chunk]).decode("ascii")) for i in range(0, len(data), chunk)]
    with open(json_path, "w", encoding="ascii") as fh:
        fh.write("[\n" + ",\n".join(parts) + "\n]\n")


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
