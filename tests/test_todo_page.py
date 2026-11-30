import glob
import http.server
import json
import os
import re
import socketserver
import subprocess
import threading
import time
import urllib.request
from playwright.sync_api import sync_playwright

REDIS_PORT = 3201
NEXT_PORT = 3200
BASE_URL = f"http://127.0.0.1:{NEXT_PORT}"
SCREENSHOT_DIR = os.path.join(os.getcwd(), ".codex-work")
LYRICS_TEXT = "第一句待办歌词\n第二句待办歌词"


def launch_browser(p):
    candidates = sorted(
        glob.glob(
            os.path.expanduser(
                "~/Library/Caches/ms-playwright/chromium_headless_shell-*/chrome-headless-shell-mac-arm64/chrome-headless-shell"
            )
        ),
        reverse=True,
    )
    if candidates:
        return p.chromium.launch(headless=True, executable_path=candidates[0])
    return p.chromium.launch(headless=True)


def create_initial_store():
    return {
        "songlist": {
            "public-1": {
                "id": "public-1",
                "name": "公开示例",
                "singers": ["公开歌手"],
                "tags": ["流行"],
                "key": 0,
                "featured": False,
                "pinned": False,
                "ensembleType": "none",
                "createdAt": "2026-01-01T00:00:00.000Z",
            },
            "public-2": {
                "id": "public-2",
                "name": "公开歌曲二",
                "singers": ["歌手二"],
                "tags": ["抒情"],
                "key": 2,
                "lyrics": "公开歌曲二不该导出的歌词",
                "featured": True,
                "pinned": False,
                "ensembleType": "none",
                "createdAt": "2026-01-02T00:00:00.000Z",
            },
            "public-3": {
                "id": "public-3",
                "name": "公开歌曲三",
                "singers": ["歌手三"],
                "tags": ["粤语"],
                "key": None,
                "hasAudio": True,
                "audioMeta": {
                    "fileName": "demo.mp3",
                    "contentType": "audio/mpeg",
                    "byteSize": 1024,
                    "durationSeconds": 30,
                    "updatedAt": "2026-01-03T00:00:00.000Z",
                },
                "featured": False,
                "pinned": False,
                "ensembleType": "chorus",
                "createdAt": "2026-01-03T00:00:00.000Z",
            }
        },
        "todolist": {
            "todo-1": {
                "id": "todo-1",
                "name": "待办示例",
                "singers": ["待办歌手"],
                "tags": ["待练"],
                "key": 1,
                "notes": "先把这首练会",
                "lyrics": "待办示例歌词",
                "featured": False,
                "pinned": True,
                "ensembleType": "duet",
                "createdAt": "2026-02-01T00:00:00.000Z",
            }
        },
    }


def start_local_upstash_server(store):
    class UpstashHandler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            return

        def exec_one(self, cmd):
            op = str(cmd[0]).upper()
            if op == "GET":
                key = cmd[1]
                val = store.get(key)
                return {"result": json.dumps(val, ensure_ascii=False) if val is not None else None}
            if op == "SET":
                key = cmd[1]
                val = cmd[2]
                if isinstance(val, str):
                    try:
                        store[key] = json.loads(val)
                    except json.JSONDecodeError:
                        store[key] = val
                else:
                    store[key] = val
                return {"result": "OK"}
            return {"result": None}

        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length).decode("utf-8")
            body = json.loads(raw)
            if isinstance(body, list) and body and isinstance(body[0], list):
                response_data = [self.exec_one(item) for item in body]
            else:
                response_data = self.exec_one(body)

            payload = json.dumps(response_data, ensure_ascii=False).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    class ReusableTCPServer(socketserver.TCPServer):
        allow_reuse_address = True

    server = ReusableTCPServer(("127.0.0.1", REDIS_PORT), UpstashHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server


def wait_for_server(url, timeout=40):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=2) as resp:
                if resp.status == 200:
                    return
        except Exception:
            time.sleep(0.3)
    raise RuntimeError(f"服务启动超时: {url}")


def fetch_json(url):
    with urllib.request.urlopen(url, timeout=10) as resp:
        return json.loads(resp.read().decode("utf-8"))


def run_tests():
    os.makedirs(SCREENSHOT_DIR, exist_ok=True)
    store = create_initial_store()
    redis_server = start_local_upstash_server(store)

    env = os.environ.copy()
    env["UPSTASH_REDIS_REST_URL"] = f"http://127.0.0.1:{REDIS_PORT}"
    env["UPSTASH_REDIS_REST_TOKEN"] = "local-test-token"
    env["SONGLIST_PASSWORD"] = "testpass"
    env["NEXT_PUBLIC_SONGLIST_PASSWORD"] = "testpass"

    next_proc = subprocess.Popen(
        ["./node_modules/.bin/next", "dev", "-p", str(NEXT_PORT), "-H", "127.0.0.1"],
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        text=True,
    )

    try:
        wait_for_server(f"{BASE_URL}/api/todo-songs")

        with sync_playwright() as p:
            browser = launch_browser(p)

            # 1. 未解锁时公开页面不显示 ToDo 入口
            desktop = browser.new_context(viewport={"width": 1280, "height": 900})
            page = desktop.new_page()
            page.on("dialog", lambda dialog: dialog.accept())
            page.goto(BASE_URL, wait_until="load")
            page.locator("text=正在加载歌曲...").wait_for(state="hidden", timeout=30000)
            assert page.locator("a", has_text="ToDo").count() == 0, "未解锁时不应显示 ToDo 入口"
            print("[未解锁隐藏入口] PASS")

            # 2. 解锁后入口位于已解锁标识与退出之间，且为浅紫色
            page.locator("button", has_text="编辑模式").click()
            page.locator('input[type="password"]').fill("testpass")
            page.locator("button", has_text="进入").click()
            page.locator("text=已解锁").wait_for(state="visible", timeout=5000)

            badge_box = page.locator("span", has_text="已解锁").bounding_box()
            todo_box = page.locator("a", has_text="ToDo").bounding_box()
            quit_box = page.locator("button", has_text="退出").bounding_box()
            assert badge_box and todo_box and quit_box
            print(f"[入口位置] badge={badge_box}, todo={todo_box}, quit={quit_box}")
            assert badge_box["x"] < todo_box["x"] < quit_box["x"], "ToDo 入口未位于已解锁与退出之间"
            assert abs(todo_box["y"] - badge_box["y"]) < 30, "ToDo 入口与已解锁标识不在同一行"

            link_bg = page.locator("a", has_text="ToDo").evaluate(
                "el => getComputedStyle(el).backgroundColor"
            )
            link_color = page.locator("a", has_text="ToDo").evaluate(
                "el => getComputedStyle(el).color"
            )
            assert link_bg == "rgb(245, 240, 255)", f"ToDo 入口不是浅紫色: {link_bg}"
            assert link_color == "rgb(139, 92, 246)", f"ToDo 入口文字不是浅紫色: {link_color}"
            page.screenshot(path=os.path.join(SCREENSHOT_DIR, "todo-public-header.png"))
            print("[入口位置与颜色] PASS")

            # 2.1 导出按钮紧挨标题，导出全部歌曲并忽略筛选
            title_box = page.locator("h1", has_text="Daisy的歌单").bounding_box()
            export_box = page.locator('[data-testid="export-songs-button"]').bounding_box()
            assert title_box and export_box
            assert export_box["x"] >= title_box["x"] + title_box["width"] - 1, "导出按钮未放在标题右侧"
            assert abs(
                export_box["y"] + export_box["height"] / 2 - (title_box["y"] + title_box["height"] / 2)
            ) < 8, "导出按钮与标题不在同一行"

            page.locator(".search-filters-row button", has_text="featured").click()
            page.wait_for_timeout(300)
            assert page.locator(".song-column > div").count() == 1, "featured 筛选未生效"

            with page.expect_download() as download_info:
                page.locator('[data-testid="export-songs-button"]').click()
            public_download = download_info.value
            assert re.fullmatch(r"daisy_songs_\d{6}_\d{6}\.json", public_download.suggested_filename), (
                f"导出文件名不正确: {public_download.suggested_filename}"
            )
            public_export_path = os.path.join(SCREENSHOT_DIR, public_download.suggested_filename)
            public_download.save_as(public_export_path)
            with open(public_export_path, encoding="utf-8") as exported_file:
                public_export = json.load(exported_file)
            assert len(public_export) == 3, f"导出未包含全部歌曲: {len(public_export)}"
            assert {song["name"] for song in public_export} == {"公开示例", "公开歌曲二", "公开歌曲三"}
            for song in public_export:
                assert "lyrics" not in song, f"导出包含歌词: {song}"
                assert "hasAudio" not in song, f"导出包含音频标记: {song}"
                assert "audioMeta" not in song, f"导出包含音频元数据: {song}"
            print("[导出全部歌曲] PASS")

            # 3. 通过入口进入待办页面
            page.locator("a", has_text="ToDo").click()
            page.wait_for_url(f"{BASE_URL}/todo", timeout=10000)
            page.locator("h1", has_text="Daisy's Todo").wait_for(state="visible", timeout=10000)
            page.locator("text=正在加载待办歌曲...").wait_for(state="hidden", timeout=10000)
            assert page.title() == "Daisy's Todo", f"页面标题不正确: {page.title()}"

            title_color = page.locator("h1", has_text="Daisy's Todo").evaluate(
                "el => getComputedStyle(el).color"
            )
            border_color = page.locator(".search-panel").evaluate(
                "el => getComputedStyle(el).borderColor"
            )
            assert title_color == "rgb(139, 92, 246)", f"待办页标题不是浅紫色主题: {title_color}"
            assert border_color == "rgb(233, 213, 255)", f"待办页边框不是浅紫色: {border_color}"
            print("[标题与浅紫色主题] PASS")

            # 待办页面不出现任何音频相关控件
            assert page.locator("audio").count() == 0, "待办页面不应有音频播放器"
            assert page.locator('button[title="只显示带音频的歌曲"]').count() == 0, "待办页面不应有音频筛选"
            assert page.locator("text=🎧").count() == 0, "待办页面不应有音频标识"
            print("[无音频控件] PASS")

            # 种子待办歌曲展示
            seed_card = page.locator(".song-column > div", has_text="待办示例")
            seed_card.wait_for(state="visible", timeout=10000)
            seed_card.click()
            page.locator('[data-testid="promote-button"]').wait_for(state="visible", timeout=5000)
            page.wait_for_timeout(300)
            page.screenshot(path=os.path.join(SCREENSHOT_DIR, "todo-desktop.png"), full_page=True)
            page.screenshot(path=os.path.join(SCREENSHOT_DIR, "todo-detail.png"))

            # 3.1 待办页面的导出按钮紧挨标题，导出全部待办歌曲
            todo_title_box = page.locator("h1", has_text="Daisy's Todo").bounding_box()
            todo_export_box = page.locator('[data-testid="export-todo-button"]').bounding_box()
            assert todo_title_box and todo_export_box
            assert todo_export_box["x"] >= todo_title_box["x"] + todo_title_box["width"] - 1, (
                "待办页导出按钮未放在标题右侧"
            )

            with page.expect_download() as download_info:
                page.locator('[data-testid="export-todo-button"]').click()
            todo_download = download_info.value
            assert re.fullmatch(r"daisy_songs_todo_\d{6}_\d{6}\.json", todo_download.suggested_filename), (
                f"待办导出文件名不正确: {todo_download.suggested_filename}"
            )
            todo_export_path = os.path.join(SCREENSHOT_DIR, todo_download.suggested_filename)
            todo_download.save_as(todo_export_path)
            with open(todo_export_path, encoding="utf-8") as exported_file:
                todo_export = json.load(exported_file)
            assert len(todo_export) == 1, f"待办导出数量不正确: {len(todo_export)}"
            assert todo_export[0]["name"] == "待办示例"
            assert "lyrics" not in todo_export[0], f"待办导出包含歌词: {todo_export[0]}"
            assert "hasAudio" not in todo_export[0], f"待办导出包含音频标记: {todo_export[0]}"
            assert "audioMeta" not in todo_export[0], f"待办导出包含音频元数据: {todo_export[0]}"
            print("[导出待办歌曲] PASS")

            # 4. 添加待办歌曲
            page.locator("button", has_text="添加歌曲").click()
            page.locator('input[placeholder="输入歌曲名称"]').fill("新待办歌")
            page.locator('input[placeholder="多个用逗号分隔"]').fill("新歌手")
            page.locator("form button[type='submit']", has_text="保存").click()
            new_card = page.locator(".song-column > div", has_text="新待办歌")
            new_card.wait_for(state="visible", timeout=10000)
            print("[添加待办歌曲] PASS")

            # 5. 待办歌曲的歌词
            new_card.click()
            page.locator('button[title="添加歌词"]').click()
            page.locator("text=暂无歌词").wait_for(state="visible", timeout=5000)
            page.locator("button", has_text="添加歌词").click()
            page.locator("textarea").fill(LYRICS_TEXT)
            page.locator("button", has_text="保存歌词").click()
            page.locator("textarea").wait_for(state="detached", timeout=10000)
            page.locator("text=第一句待办歌词").wait_for(state="visible", timeout=10000)
            page.locator('button[title="关闭"]').click()
            page.locator("text=第一句待办歌词").wait_for(state="detached", timeout=5000)
            print("[待办歌曲歌词] PASS")

            # 6. 加入公开歌单并从待办移除
            page.locator('[data-testid="promote-button"]').click()
            page.locator(".song-column > div", has_text="新待办歌").wait_for(state="detached", timeout=10000)

            todo_names = [song["name"] for song in fetch_json(f"{BASE_URL}/api/todo-songs")["data"]]
            public_songs = fetch_json(f"{BASE_URL}/api/songs")["data"]
            public_names = [song["name"] for song in public_songs]
            assert "新待办歌" not in todo_names, f"加入歌单后仍在待办中: {todo_names}"
            assert "新待办歌" in public_names, f"加入歌单后未出现在公开歌单: {public_names}"

            promoted = next(song for song in public_songs if song["name"] == "新待办歌")
            assert promoted["lyrics"] == LYRICS_TEXT, f"歌词未随歌曲加入公开歌单: {promoted.get('lyrics')}"
            assert "hasAudio" not in promoted, f"公开歌单中的歌曲不应带音频标记: {promoted}"
            assert "audioMeta" not in promoted, f"公开歌单中的歌曲不应带音频元数据: {promoted}"
            print("[加入歌单并从待办移除] PASS")

            # 公开页面能看到加入的歌曲
            public_page = desktop.new_page()
            public_page.on("dialog", lambda dialog: dialog.accept())
            public_page.goto(BASE_URL, wait_until="load")
            public_page.locator("text=正在加载歌曲...").wait_for(state="hidden", timeout=30000)
            assert public_page.locator(".song-column > div", has_text="新待办歌").count() == 1, (
                "公开页面未显示加入的歌曲"
            )
            print("[公开页面显示] PASS")

            # 7. 未登录状态直接访问 /todo 也能看到页面
            direct = browser.new_context(viewport={"width": 1280, "height": 900})
            direct_page = direct.new_page()
            direct_page.goto(f"{BASE_URL}/todo", wait_until="load")
            direct_page.locator("h1", has_text="Daisy's Todo").wait_for(state="visible", timeout=10000)
            direct_page.locator("text=正在加载待办歌曲...").wait_for(state="hidden", timeout=10000)
            assert direct_page.locator(".song-column > div", has_text="待办示例").count() == 1
            print("[直接访问显示页面] PASS")

            # 8. 手机端待办页面布局
            mobile = browser.new_context(viewport={"width": 390, "height": 844})
            mobile_page = mobile.new_page()
            mobile_page.on("dialog", lambda dialog: dialog.accept())
            mobile_page.goto(BASE_URL, wait_until="load")
            mobile_page.locator("text=正在加载歌曲...").wait_for(state="hidden", timeout=30000)
            mobile_page.locator("button", has_text="编辑模式").click()
            mobile_page.locator('input[type="password"]').fill("testpass")
            mobile_page.locator("button", has_text="进入").click()
            mobile_page.locator("text=已解锁").wait_for(state="visible", timeout=5000)
            header_overflow = mobile_page.locator("main").evaluate(
                "el => el.scrollWidth - el.clientWidth"
            )
            assert header_overflow <= 1, f"手机端公开页面出现横向溢出: {header_overflow}"
            mobile_page.screenshot(path=os.path.join(SCREENSHOT_DIR, "todo-public-mobile.png"))

            mobile_page.goto(f"{BASE_URL}/todo", wait_until="load")
            mobile_page.locator("text=正在加载待办歌曲...").wait_for(state="hidden", timeout=10000)
            m_left = mobile_page.locator(".left-panel").bounding_box()
            m_right = mobile_page.locator(".right-panel").bounding_box()
            m_main = mobile_page.locator("main").bounding_box()
            print(f"[手机端布局] main={m_main}, left={m_left}, right={m_right}")
            assert abs(m_left["width"] - m_right["width"]) <= 2.0, "手机端左右栏应保持 50%/50%"
            mobile_page.screenshot(path=os.path.join(SCREENSHOT_DIR, "todo-mobile.png"))

            browser.close()
            print("ALL TODO PAGE TESTS PASSED")
    finally:
        next_proc.terminate()
        try:
            next_proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            next_proc.kill()
        redis_server.shutdown()
        redis_server.server_close()


if __name__ == "__main__":
    run_tests()
