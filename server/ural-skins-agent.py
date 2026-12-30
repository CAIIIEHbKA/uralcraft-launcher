#!/usr/bin/env python3
"""URALCRAFT skin apply agent.

Listens to a private ntfy.sh topic and applies premium preset skins on the
Paper server through SkinsRestorer + RCON. Runs on the Minecraft host.
"""
import hashlib
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
import uuid

SERVER_DIR = os.environ.get("URAL_SERVER_DIR", "/home/flex/uralservermincraft")
CMD_TOPIC = os.environ.get("URAL_SKIN_CMD_TOPIC", "uralcraft-skins-cmd-8a3e09c1d2d250db")
STATUS_TOPIC = os.environ.get("URAL_SKIN_STATUS_TOPIC", "uralcraft-skins-status-e52ec17a5b03ac38")
NTFY = "https://ntfy.sh"
MCRCON = "/usr/local/bin/mcrcon"
RCON_HOST = "127.0.0.1"
RCON_PORT = "25575"

# Canonical premium account name -> Mojang UUID.
# Keep in sync with src/renderer/assets/skins/presets.json.
ALLOWED_SKINS = {
    "Technoblade": "b876ec32e396476ba1158438d83c67d4",
    "Dream": "ec70bcaf702f4bb8b48d276fa52a780c",
    "GeorgeNotFound": "bd3dd5a404384699b2fd36f518154b41",
    "Sapnap": "c66f7c8aed0c446990b0421d8ff7ca49",
    "PhilzA": "f327197be9dd449182cd6cef1d59346e",
    "CaptainSparklez": "5f820c3958834392b1743125ac05e38c",
    "TommyInnit": "e80e8194323e414298515e1bcb8a3508",
    "Tubbo": "b25efb42bda644138da94eae3d345746",
    "Grian": "5f8eb73b25be4c5aa50fd27d65e30ca0",
    "KarlJacobs": "014c89d5701a43ae9d0dbf5568cb5286",
    "Notch": "069a79f444e94726a5befca90e38aaf5",
    "MrBeAsT": "a7e004eaf7cf43d2b34d5c1a3871c667",
}
# Custom skins created on the server with `sr createcustom <name> ...`.
# The identifier in SkinsRestorer player files is the custom skin name.
CUSTOM_SKINS = {
    "mrbeastwhite": "mrbeastwhite",
}
NAME_RE = re.compile(r"^[A-Za-z0-9_]{1,16}$")


def log(message):
    print(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {message}", flush=True)


def rcon_password():
    with open(os.path.join(SERVER_DIR, "server.properties"), "r", encoding="utf-8", errors="replace") as handle:
        for line in handle:
            if line.startswith("rcon.password="):
                return line.split("=", 1)[1].strip()
    raise RuntimeError("rcon.password not found")


def whitelist_map():
    path = os.path.join(SERVER_DIR, "whitelist.json")
    try:
        with open(path, "r", encoding="utf-8") as handle:
            entries = json.load(handle)
    except Exception:
        entries = []
    result = {}
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        name = str(entry.get("name") or "").strip()
        if name and name.lower() not in result:
            result[name.lower()] = name
    return result


def offline_uuid(name):
    raw = bytearray(hashlib.md5(("OfflinePlayer:" + name).encode("utf-8")).digest())
    raw[6] = (raw[6] & 0x0F) | 0x30
    raw[8] = (raw[8] & 0x3F) | 0x80
    return str(uuid.UUID(bytes=bytes(raw)))


def run_rcon(command):
    password = rcon_password()
    proc = subprocess.run(
        [MCRCON, "-H", RCON_HOST, "-P", RCON_PORT, "-p", password, command],
        capture_output=True,
        text=True,
        timeout=35,
    )
    output = (proc.stdout or "") + (proc.stderr or "")
    return proc.returncode, output.strip()


def publish_status(payload):
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        f"{NTFY}/{STATUS_TOPIC}",
        data=data,
        method="POST",
        headers={
            "Content-Type": "application/json; charset=utf-8",
            "Cache": "yes",
            "User-Agent": "uralcraft-skins-agent/1.0",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as response:
            response.read()
    except Exception as error:
        log(f"failed to publish status: {error}")


def apply_skin(payload):
    request_id = str(payload.get("requestId") or "")
    nick_raw = str(payload.get("nick") or "").strip()
    skin_raw = str(payload.get("skin") or "").strip()

    def fail(message):
        log(f"request {request_id}: FAIL {message} (nick={nick_raw!r}, skin={skin_raw!r})")
        if request_id:
            publish_status({"requestId": request_id, "ok": False, "message": message})

    if not request_id:
        fail("Нет идентификатора запроса.")
        return

    whitelist = whitelist_map()
    canonical_nick = whitelist.get(nick_raw.lower())
    if not canonical_nick:
        fail("Ник не найден в whitelist сервера. Скин доступен только игрокам URALCRAFT.")
        return
    if not NAME_RE.match(canonical_nick):
        fail("Некорректный ник для offline-аккаунта.")
        return

    canonical_skin = next((name for name in ALLOWED_SKINS if name.lower() == skin_raw.lower()), None)
    is_custom = False
    if canonical_skin:
        expected_skin = ALLOWED_SKINS[canonical_skin]
    else:
        canonical_skin = next((name for name in CUSTOM_SKINS if name.lower() == skin_raw.lower()), None)
        if not canonical_skin:
            fail("Этот скин не входит в список доступных пресетов.")
            return
        is_custom = True
        expected_skin = CUSTOM_SKINS[canonical_skin]
        custom_file = os.path.join(SERVER_DIR, "plugins", "SkinsRestorer", "skins", f"{canonical_skin}.customskin")
        if not os.path.exists(custom_file):
            fail("Кастомный скин не найден на сервере.")
            return

    target_uuid = offline_uuid(canonical_nick)
    player_file = os.path.join(SERVER_DIR, "plugins", "SkinsRestorer", "players", f"{target_uuid}.player")

    def selected():
        try:
            with open(player_file, "r", encoding="utf-8") as handle:
                data = json.load(handle)
            identifier = str((data.get("skinIdentifier") or {}).get("identifier") or "")
            # Most premium skins are stored as PLAYER (Mojang UUID); Technoblade is
            # bundled in SkinsRestorer as a CUSTOM hardcoded skin with id "technoblade";
            # our custom skins (e.g. mrbeastwhite) use their custom skin name.
            return (
                identifier.replace("-", "").lower() == str(expected_skin).replace("-", "").lower()
                or identifier.lower() == canonical_skin.lower()
            )
        except Exception:
            return False

    try:
        log(f"request {request_id}: applying {canonical_skin} to {canonical_nick} ({target_uuid})")
        started = time.time()
        # SkinsRestorer's /skin set accepts a player UUID as the target selector,
        # so this also works while the player is offline.
        returncode, output = run_rcon(f"skin set {canonical_skin} {target_uuid}")
        if returncode != 0:
            fail(f"RCON вернул ошибку: {output[:180] or returncode}")
            return

        deadline = time.time() + 22
        while time.time() < deadline:
            if selected():
                message = f"Скин «{canonical_skin}» применён для {canonical_nick}."
                log(f"request {request_id}: OK in {time.time() - started:.1f}s")
                publish_status({"requestId": request_id, "ok": True, "message": message, "nick": canonical_nick, "skin": canonical_skin})
                return
            time.sleep(0.7)

        fail("Сервер не успел получить скин из Mojang. Попробуй ещё раз чуть позже.")
    except subprocess.TimeoutExpired:
        fail("Сервер не ответил на команду скина. Попробуй ещё раз.")
    except Exception as error:
        fail(f"Ошибка применения скина: {error}")


def handle_message(raw):
    try:
        data = json.loads(raw)
    except Exception:
        log(f"ignored non-json message: {raw[:160]!r}")
        return
    if not isinstance(data, dict):
        return
    if data.get("type") == "apply":
        apply_skin(data)
    else:
        log(f"ignored message type: {data.get('type')!r}")


def stream_loop():
    url = f"{NTFY}/{CMD_TOPIC}/json"
    log(f"starting agent, cmd topic={CMD_TOPIC}")
    while True:
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "uralcraft-skins-agent/1.0", "Accept": "application/x-ndjson"})
            with urllib.request.urlopen(req, timeout=90) as response:
                log("connected to ntfy stream")
                for raw_line in response:
                    line = raw_line.decode("utf-8", "replace").strip()
                    if not line:
                        continue
                    try:
                        event = json.loads(line)
                    except Exception:
                        continue
                    if event.get("event") == "message":
                        handle_message(str(event.get("message") or ""))
        except Exception as error:
            log(f"stream error: {error}; reconnecting in 3s")
            time.sleep(3)


if __name__ == "__main__":
    try:
        stream_loop()
    except KeyboardInterrupt:
        sys.exit(0)
