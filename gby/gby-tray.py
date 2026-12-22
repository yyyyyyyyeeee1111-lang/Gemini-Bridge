"""GBY 托盘监控：任务栏托盘小图标，鼠标悬停显示 tiny/tina 额度与桥接状态；双击打开状态看板。
用项目 venv 的 pythonw 启动（pystray + Pillow 已装在 venv）：pythonw gby-tray.py
数据来源：state\\quota-monitor.json（由 gby-quota-monitor.mjs 每 5 分钟刷新）
"""
import ctypes
import json
import os
import subprocess
import sys
import threading
import time

import pystray
from PIL import Image, ImageDraw, ImageFont

STATE_DIR = r"D:\Projects\GBY\state"
STATE_FILE = os.path.join(STATE_DIR, "quota-monitor.json")
DASHBOARD = os.path.join(STATE_DIR, "gby-dashboard.html")
MONITOR = r"D:\Projects\GBY\tools\gby-quota-monitor.mjs"
NODE = r"C:\Program Files\nodejs\node.exe"
PIDFILE = os.path.join(STATE_DIR, "gby-tray.pid")
CREATE_NO_WINDOW = 0x08000000


def ensure_single():
    try:
        pid = int(open(PIDFILE, encoding="utf-8").read().strip())
        if pid and pid != os.getpid():
            k32 = ctypes.windll.kernel32
            k32.OpenProcess.restype = ctypes.c_void_p
            k32.OpenProcess.argtypes = [ctypes.c_uint32, ctypes.c_int, ctypes.c_uint32]
            k32.CloseHandle.argtypes = [ctypes.c_void_p]
            h = k32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
            if h:
                k32.CloseHandle(h)
                sys.exit(0)
    except Exception:
        pass
    try:
        open(PIDFILE, "w", encoding="utf-8").write(str(os.getpid()))
    except Exception:
        pass


def load_state():
    try:
        with open(STATE_FILE, encoding="utf-8") as fh:
            return json.load(fh)
    except Exception:
        return {}


def pct_color(p):
    if p is None:
        return (150, 148, 140)
    if p >= 95:
        return (192, 57, 43)
    if p >= 75:
        return (201, 138, 27)
    return (61, 139, 95)


def make_icon(tiny_pct):
    img = Image.new("RGBA", (64, 64), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle((4, 4, 60, 60), radius=14, fill=pct_color(tiny_pct))
    txt = "?" if tiny_pct is None else str(int(tiny_pct))
    try:
        font = ImageFont.truetype(r"C:\Windows\Fonts\segoeuib.ttf", 30 if len(txt) <= 2 else 22)
    except Exception:
        font = ImageFont.load_default()
    try:
        bbox = d.textbbox((0, 0), txt, font=font)
        w, h = bbox[2] - bbox[0], bbox[3] - bbox[1]
        d.text(((64 - w) / 2 - bbox[0], (64 - h) / 2 - bbox[1]), txt, font=font, fill=(255, 255, 255))
    except Exception:
        d.text((20, 16), txt, fill=(255, 255, 255))
    return img


def fmt_countdown(reset_at_ms):
    if not reset_at_ms:
        return None
    rem = max(0, int(reset_at_ms / 1000 - time.time()))
    if rem <= 0:
        return "已重置"
    h, r = divmod(rem, 3600)
    m, s = divmod(r, 60)
    if h > 0:
        return f"{h}:{m:02d}:{s:02d}"
    return f"{m}:{s:02d}"


def today_stats(history, key):
    """从近 24h 历史里算今天（本地自然日）的峰值和每周额度增量。"""
    import datetime

    midnight = datetime.datetime.combine(datetime.date.today(), datetime.time.min).timestamp() * 1000
    arr = [
        h
        for h in (history or [])
        if isinstance(h, dict) and h.get("t") and h["t"] >= midnight and isinstance(h.get(key), list) and len(h[key]) == 2
    ]
    if not arr:
        return None
    cur_vals = [h[key][0] for h in arr if h[key][0] is not None]
    wk_vals = [h[key][1] for h in arr if h[key][1] is not None]
    peak = max(cur_vals) if cur_vals else None
    delta = (wk_vals[-1] - wk_vals[0]) if wk_vals else None
    return peak, delta


def fmt_l1(u):
    """L1：5h 额度 + 重置精确到秒的倒计时。"""
    if not u:
        return "未运行"
    c = u.get("current")
    s = f"{c if c is not None else '?'}%"
    cd = fmt_countdown(u.get("resetAt"))
    if cd:
        s += f" 重置{cd}"
    elif u.get("resetMin") is not None:
        s += f" 重置{u.get('resetMin')}分"
    if u.get("exhausted"):
        s += " [上限]"
    return s


def fmt_l2(u, st):
    """L2：每周额度 + 今日历史消耗（今日峰值、周额度增量）。"""
    if not u:
        return ""
    w = u.get("weekly")
    s = f"周{w if w is not None else '?'}%"
    if st:
        peak, delta = st
        if delta is not None:
            s += f" 今日{'+' if delta >= 0 else ''}{delta}%"
        if peak is not None:
            s += f" 峰{peak}%"
    return s


def tooltip(state):
    last = state.get("last") or {}
    h = state.get("health") or {}
    hist = state.get("history") or []
    ok = lambda x: "✓" if (x or {}).get("ok") else "✗"
    lines = [
        f"tiny {fmt_l1(last.get('tiny'))}",
        fmt_l2(last.get("tiny"), today_stats(hist, "tiny")),
        f"tina {fmt_l1(last.get('tina'))}",
        fmt_l2(last.get("tina"), today_stats(hist, "tina")),
        f"桥接{ok(h.get('local'))} 隧道{ok(h.get('tunnel'))}",
    ]
    return "\n".join(x for x in lines if x)[:127]


def open_dashboard(icon=None, item=None):
    try:
        os.startfile(DASHBOARD)
    except Exception:
        pass


def check_now(icon=None, item=None):
    def run():
        try:
            subprocess.run([NODE, MONITOR, "--once"], timeout=120, creationflags=CREATE_NO_WINDOW)
        except Exception:
            pass

    threading.Thread(target=run, daemon=True).start()


def quit_app(icon, item):
    icon.stop()


def main():
    ensure_single()
    state = load_state()
    last = state.get("last") or {}
    icon = pystray.Icon(
        "gby-monitor",
        make_icon((last.get("tiny") or {}).get("current")),
        tooltip(state),
        menu=pystray.Menu(
            pystray.MenuItem("打开状态看板", open_dashboard, default=True),
            pystray.MenuItem("立即检查一次", check_now),
            pystray.MenuItem("退出托盘图标", quit_app),
        ),
    )

    def refresh_loop():
        while True:
            time.sleep(5)
            try:
                st = load_state()
                t = (st.get("last") or {}).get("tiny") or {}
                icon.icon = make_icon(t.get("current"))
                icon.title = tooltip(st)
                icon.update_menu()
            except Exception:
                pass

    threading.Thread(target=refresh_loop, daemon=True).start()
    icon.run()


if __name__ == "__main__":
    main()
