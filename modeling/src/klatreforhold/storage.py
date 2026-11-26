"""Lagring av observasjoner og varselarkiv.

- Supabase (produksjon): settes opp når SUPABASE_URL og SUPABASE_SERVICE_ROLE_KEY finnes.
  Bruker PostgREST direkte med requests (ingen ekstra avhengighet).
- CSV i data/labels/ (lokal utvikling): brukes ellers.
"""
from __future__ import annotations

import csv
import json
import os
import threading
from pathlib import Path

import pandas as pd
import requests

from .config import ROOT

FIELDS = ["time", "status", "predikert_status", "riktig", "kommentar", "sig", "kilde", "registrert"]


def _flagg(v):
    """true/false/null (Supabase) eller 1/0/"" (CSV) -> 1/0/"" slik API-et svarer."""
    if v is None or v == "" or (isinstance(v, float) and v != v):
        return ""
    return int(float(v))


class CsvStorage:
    navn = "csv"

    def __init__(self, label_dir: Path | None = None):
        self.dir = Path(label_dir or ROOT / "data" / "labels")
        self._lock = threading.Lock()

    def _path(self, felt: str) -> Path:
        self.dir.mkdir(parents=True, exist_ok=True)
        return self.dir / f"{felt}_observasjoner.csv"

    def add_observation(self, felt: str, row: dict) -> None:
        path = self._path(felt)
        with self._lock:
            new = not path.exists() or path.stat().st_size == 0
            if not new:
                self._oppgrader(path)
            with open(path, "a", newline="", encoding="utf-8") as f:
                wr = csv.DictWriter(f, fieldnames=FIELDS)
                if new:
                    wr.writeheader()
                wr.writerow({k: row.get(k, "") for k in FIELDS})

    @staticmethod
    def _oppgrader(path: Path) -> None:
        """Filer fra før `sig` fantes får kolonnen lagt til, så nye rader ikke forskyves."""
        with open(path, encoding="utf-8", newline="") as f:
            header = next(csv.reader(f), [])
        if header != FIELDS:
            df = pd.read_csv(path, dtype=str, keep_default_na=False).reindex(columns=FIELDS, fill_value="")
            df.to_csv(path, index=False)

    def list_observations(self, felt: str, limit: int = 50) -> pd.DataFrame:
        path = self._path(felt)
        if not path.exists() or path.stat().st_size == 0:
            return pd.DataFrame(columns=FIELDS)
        df = pd.read_csv(path, dtype=str, keep_default_na=False).reindex(columns=FIELDS, fill_value="")
        for col in ("riktig", "sig"):
            df[col] = df[col].map(_flagg)
        return df.tail(limit).iloc[::-1]

    def save_forecast(self, felt: str, rows: list[dict]) -> int:
        return 0  # varselarkiv lagres bare i Supabase

    def load_checkpoint(self, felt, before, signature):
        path = self.dir / f"{felt}_tilstand.json"
        if not path.exists():
            return None
        rows = json.loads(path.read_text(encoding="utf-8"))
        valid = [r for r in rows if r["config_hash"] == signature and pd.Timestamp(r["tid"]) <= before]
        return max(valid, key=lambda r: r["tid"]) if valid else None

    def save_checkpoints(self, rows):
        for felt in {r["felt"] for r in rows}:
            self.dir.mkdir(parents=True, exist_ok=True)
            path = self.dir / f"{felt}_tilstand.json"
            selected = [r for r in rows if r["felt"] == felt]
            tmp = path.with_suffix(".tmp")
            tmp.write_text(json.dumps(selected, allow_nan=False), encoding="utf-8")
            tmp.replace(path)

    def save_station_forecast(self, rows: list[dict]) -> int:
        return 0

    def save_station_obs(self, rows: list[dict]) -> int:
        return 0

    def save_weather(self, rows: list[dict]) -> int:
        return 0  # værinput lagres bare i Supabase

    def save_bones(self, rows: list[dict]) -> int:
        return 0  # målingene fra Bønes lagres bare i Supabase

    def bones_readings(self, since) -> pd.DataFrame:
        return pd.DataFrame()


class SupabaseStorage:
    navn = "supabase"

    def __init__(self, url: str, key: str):
        self.base = url.rstrip("/") + "/rest/v1"
        self.s = requests.Session()
        self.s.headers.update({"apikey": key, "Authorization": f"Bearer {key}", "Content-Type": "application/json"})

    def add_observation(self, felt: str, row: dict) -> None:
        body = {"felt": felt, "tid": row["time"], "status": row["status"],
                "predikert_status": row.get("predikert_status") or None,
                "riktig": None if row.get("riktig") in ("", None) else bool(int(row["riktig"])),
                "kommentar": row.get("kommentar") or None,
                "sig": None if row.get("sig") in ("", None) else bool(int(row["sig"])),
                "kilde": row.get("kilde") or "web"}
        r = self.s.post(f"{self.base}/observasjoner", json=body, headers={"Prefer": "return=minimal"}, timeout=20)
        r.raise_for_status()

    def list_observations(self, felt: str, limit: int = 50) -> pd.DataFrame:
        r = self.s.get(f"{self.base}/observasjoner", params={
            "felt": f"eq.{felt}", "order": "registrert.desc", "limit": str(limit),
            "select": "tid,status,predikert_status,riktig,kommentar,sig,kilde,registrert"}, timeout=20)
        r.raise_for_status()
        df = pd.DataFrame(r.json())
        if df.empty:
            return pd.DataFrame(columns=FIELDS)
        df = df.rename(columns={"tid": "time"}).reindex(columns=FIELDS)
        df["riktig"] = df["riktig"].map(_flagg)
        df["sig"] = df["sig"].map(_flagg)
        return df.fillna("")

    def all_observations(self, felt: str | None = None, include_dev: bool = False) -> pd.DataFrame:
        """Alle observasjoner (for trening), sidevis. Observasjoner fra utvikling (kilde=dev/test) utelates."""
        out, start, page = [], 0, 1000
        while True:
            params = {"select": "*", "order": "id.asc"}
            if felt:
                params["felt"] = f"eq.{felt}"
            if not include_dev:
                params["kilde"] = "not.in.(dev,test)"
            r = self.s.get(f"{self.base}/observasjoner", params=params,
                           headers={"Range-Unit": "items", "Range": f"{start}-{start + page - 1}"}, timeout=30)
            r.raise_for_status()
            rows = r.json()
            out.extend(rows)
            if len(rows) < page:
                break
            start += page
        return pd.DataFrame(out)

    def forecast_archive(self, felt: str) -> pd.DataFrame:
        """Hele varselarkivet for feltet (tid, generert, ledetid_timer, status), sidevis."""
        out, start, page = [], 0, 1000
        while True:
            r = self.s.get(f"{self.base}/varsel", params={
                "felt": f"eq.{felt}", "select": "tid,generert,ledetid_timer,status", "order": "generert.asc,tid.asc"},
                headers={"Range-Unit": "items", "Range": f"{start}-{start + page - 1}"}, timeout=60)
            r.raise_for_status()
            rows = r.json()
            out.extend(rows)
            if len(rows) < page:
                break
            start += page
        return pd.DataFrame(out)

    def save_latest(self, felt: str, varsel: dict) -> None:
        """Overskriver siste komplette varsel for feltet (leses av nettsiden)."""
        body = {"felt": felt, "generert": varsel["generert"], "data": varsel}
        r = self.s.post(f"{self.base}/varsel_siste", json=body, params={"on_conflict": "felt"},
                        headers={"Prefer": "resolution=merge-duplicates,return=minimal"}, timeout=30)
        r.raise_for_status()

    def load_checkpoint(self, felt, before, signature):
        r = self.s.get(f"{self.base}/modelltilstand", params={"felt": f"eq.{felt}",
            "tid": f"lte.{before.isoformat()}", "config_hash": f"eq.{signature}",
            "select": "*", "order": "tid.desc", "limit": "1"}, timeout=20)
        r.raise_for_status()
        rows = r.json()
        return rows[0] if rows else None

    def save_checkpoints(self, rows):
        return self._upsert("modelltilstand", rows, "felt,tid,config_hash")

    def _upsert(self, table: str, rows: list[dict], conflict: str) -> int:
        if not rows:
            return 0
        r = self.s.post(f"{self.base}/{table}", json=rows, params={"on_conflict": conflict},
                        headers={"Prefer": "resolution=merge-duplicates,return=minimal"}, timeout=60)
        r.raise_for_status()
        return len(rows)

    def save_station_forecast(self, rows: list[dict]) -> int:
        return self._upsert("stasjon_varsel", rows, "stasjon,generert,tid")

    def save_station_obs(self, rows: list[dict]) -> int:
        return self._upsert("stasjon_maling", rows, "stasjon,tid")

    def station_forecasts(self, station: str) -> pd.DataFrame:
        return _paged(self, "stasjon_varsel", {"stasjon": f"eq.{station}", "select": "*", "order": "generert.asc,tid.asc"})

    def station_observations(self, station: str) -> pd.DataFrame:
        return _paged(self, "stasjon_maling", {"stasjon": f"eq.{station}", "select": "*", "order": "tid.asc"})

    def save_weather(self, rows: list[dict]) -> int:
        """Via lagre_vaer(): en MET Nordic-analyse overskrives aldri av reservevær fra en senere kjøring."""
        if not rows:
            return 0
        r = self.s.post(f"{self.base}/rpc/lagre_vaer", json={"rader": rows}, timeout=60)
        r.raise_for_status()
        return int(r.json())

    def save_bones(self, rows: list[dict]) -> int:
        return self._upsert("bones_maling", rows, "tid")

    def bones_readings(self, since) -> pd.DataFrame:
        since = pd.Timestamp(since).tz_convert("UTC").isoformat()
        return _paged(self, "bones_maling", {"tid": f"gte.{since}", "select": "*", "order": "tid.asc"})

    def weather(self, felt: str) -> pd.DataFrame:
        """Værinputen timesjobben har lagret for feltet, som værtabell (UTC-indeks, samme kolonner som get_weather)."""
        df = _paged(self, "vaer", {"felt": f"eq.{felt}", "select": "*", "order": "tid.asc"})
        if df.empty:
            return df
        df.index = pd.to_datetime(df.pop("tid"), utc=True).rename("time")
        text = ["weather_source", "weather_kind", "weather_issued", "precipitation_source"]
        num = [c for c in df.columns if c not in text + ["felt", "generert"]]
        df[num] = df[num].astype(float)
        return df.drop(columns=["felt", "generert"])

    def save_forecast(self, felt: str, rows: list[dict]) -> int:
        if not rows:
            return 0
        r = self.s.post(f"{self.base}/varsel", json=rows, params={"on_conflict": "felt,generert,tid"},
                        headers={"Prefer": "resolution=ignore-duplicates,return=minimal"}, timeout=30)
        r.raise_for_status()
        return len(rows)


def _paged(storage, table: str, params: dict, page: int = 1000) -> pd.DataFrame:
    out, start = [], 0
    while True:
        r = storage.s.get(f"{storage.base}/{table}", params=params,
                          headers={"Range-Unit": "items", "Range": f"{start}-{start + page - 1}"}, timeout=60)
        r.raise_for_status()
        rows = r.json()
        out.extend(rows)
        if len(rows) < page:
            return pd.DataFrame(out)
        start += page


def get_storage():
    url = os.environ.get("SUPABASE_URL")
    key = os.environ.get("SUPABASE_SERVICE_ROLE_KEY") or os.environ.get("SUPABASE_SECRET_KEY")
    if url and key:
        return SupabaseStorage(url, key)
    return CsvStorage()
