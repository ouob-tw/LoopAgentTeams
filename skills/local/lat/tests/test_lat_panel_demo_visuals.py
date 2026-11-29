"""question ask/upsert check lettered demo links against the published page; disposable files only."""
import json
import unittest

from test_lat_panel_ask import HUMAN, SECTION, AskTestCase

KEY = "secret-demo-key"
BOARD = "https://board.example/demo/pick/"
LAN = f"http://lan.example:7111/pick/?k={KEY}"
PUBLIC = "https://pages.example/pick/"


class DemoVisualCase(AskTestCase):
    def setUp(self):
        super().setUp()
        self.demos = self.root / "demo-data"
        self.site = self.demos / "site"
        self.site.mkdir(parents=True)
        (self.demos / ".key").write_text(KEY + "\n")
        self.configure(host="lan.example", port=7111, board="https://board.example",
                       data=str(self.demos))
        self.unit("lat-board.service.d/demo-site.conf",
                  "[Service]\nEnvironment=LAT_BOARD_DEMO_URL=https://pages.example\n")

    def configure(self, **settings):
        (self.root / "demo.json").write_text(json.dumps(settings))
        self.env["DEMO_CONFIG"] = str(self.root / "demo.json")

    def unit(self, name, text):
        path = self.root / "xdg/systemd/user" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)

    def page(self, *versions, name="pick", file="index.html"):
        """Publish a page with one section per ``(variant, title)``; no title omits data-title."""
        folder = self.site / name
        folder.mkdir(parents=True, exist_ok=True)
        sections = "".join(
            f'<section data-variant="{variant}"'
            + (f' data-title="{title}"' if title else "") + ">x</section>"
            for variant, title in versions)
        (folder / file).write_text(f"<main>{sections}</main>")

    def example(self, first="丙 直打開關"):
        self.page(("c", first), ("a", "B 維持現狀"), ("b", "C 點畫面直接打"))

    def ask_link(self, url, letter="A", *extra, question_id="Q1"):
        return self.ask(SECTION, *HUMAN, "--visual", f"{letter}|{url}", *extra,
                        question_id=question_id)

    def upsert_link(self, url, letter="A"):
        return self.cli("question", "upsert", "--questions", self.questions,
                        "--decisions", self.decisions, "--id", "Q1",
                        "--file", self.section(SECTION), "--visual", f"{letter}|{url}")

    def tree(self):
        return {path: path.read_bytes() for path in (self.root / ".lat").rglob("*")
                if path.is_file() and not path.name.endswith(".lock")}

    def assert_refused(self, result, *words):
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("demo link refused", result.stderr)
        for word in words:
            self.assertIn(word, result.stderr)
        self.assertNotIn(KEY, result.stdout + result.stderr)

    def assert_asked(self, result, warned=None):
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("Q1 · r", self.questions.read_text())
        if warned is None:
            self.assertNotIn("not checked", result.stderr)
        else:
            self.assertIn("not checked", result.stderr)
            self.assertIn(warned, result.stderr)
        self.assertNotIn(KEY, result.stderr)


class RefusalTests(DemoVisualCase):
    def test_a_title_with_another_code_is_refused_until_it_matches_the_option(self):
        self.example()

        result = self.ask_link(BOARD + "#c")

        self.assert_refused(result, "option A", "丙 直打開關", "publish")
        self.assertFalse(self.questions.exists())
        self.assertFalse(self.record().exists())

        self.example("A 直打開關")
        self.assert_asked(self.ask_link(BOARD + "#c"))

    def test_every_address_of_the_demo_is_checked(self):
        self.example()
        for url in (BOARD + "#c", LAN + "#c", PUBLIC + "#c",
                    f"http://other-name.example:7111/pick/?k={KEY}#c",
                    "https://board.example/demo/pick#c", PUBLIC + "index.html#c",
                    "https://BOARD.example:443/demo/pick/#c"):
            with self.subTest(url=url.replace(KEY, "<key>")):
                self.assert_refused(self.ask_link(url), "丙 直打開關")

    def test_a_missing_or_unknown_version_is_refused_with_the_one_to_link(self):
        self.example("A 直打開關")
        for url in (BOARD, BOARD + "#", BOARD + "#z", LAN + "#z", BOARD + "#%63"):
            with self.subTest(url=url.replace(KEY, "<key>")):
                self.assert_refused(self.ask_link(url), "option A", "#c", "A 直打開關")
        # A key written after # is part of the version, which is never echoed.
        self.assert_refused(self.ask_link(f"http://lan.example:7111/pick/#c?k={KEY}"), "#c")

    def test_the_title_must_start_with_the_letter_as_a_code_of_its_own(self):
        for title, ok in (("A", True), ("A. 直打開關", True), ("A直打開關", True),
                          ("A：直打", True), ("About", False), ("A2 直打", False),
                          ("方案 A", False), ("B 直打", False)):
            with self.subTest(title=title):
                self.page(("a", title), ("b", "B 其他"))
                result = self.upsert_link(BOARD + "#a")
                if ok:
                    self.assertEqual(result.returncode, 0, result.stderr)
                else:
                    self.assert_refused(result, title)

    def test_a_version_without_a_title_is_named_by_its_variant(self):
        self.page(("a", None), ("b", None))
        self.assert_refused(self.upsert_link(BOARD + "#b", "A"), "#b", "#a")
        self.assert_asked(self.upsert_link(BOARD + "#a", "A"))

    def test_upsert_and_a_revising_ask_change_nothing_when_refused(self):
        self.example("A 直打開關")
        self.assert_asked(self.ask_link(BOARD + "#c"))
        before = self.tree()

        revised = SECTION.replace("驗收都過了。", "驗收過了。")
        for result in (
            self.ask(revised, "--visual", f"A|{BOARD}#a"),
            self.cli("question", "upsert", "--questions", self.questions,
                     "--decisions", self.decisions, "--id", "Q1",
                     "--file", self.section(revised), "--visual", f"A|{BOARD}"),
            self.upsert_link(PUBLIC + "#b", "A"),
        ):
            self.assert_refused(result, "Nothing was changed")
            self.assertEqual(self.tree(), before)

    def test_a_link_written_in_the_question_file_is_checked_too(self):
        self.example()
        result = self.ask(f"{SECTION}\n【示意】A|{BOARD}#c\n", *HUMAN)
        self.assert_refused(result, "丙 直打開關")
        self.assertFalse(self.record().exists())

    def test_one_bad_link_among_good_ones_refuses_the_question(self):
        self.example("A 直打開關")
        result = self.ask(SECTION, *HUMAN, "--visual", f"A|{BOARD}#c",
                          "--visual", f"B|{BOARD}#b")
        self.assert_refused(result, "option B", "C 點畫面直接打", "#a")
        self.assertFalse(self.questions.exists())


class PassingTests(DemoVisualCase):
    def test_versions_without_an_option_may_sit_beside_the_options(self):
        self.page(("now", "現在"), ("a", "A 列在已關閉"), ("b", "B 不列在名冊"))
        self.assert_asked(self.ask(SECTION, *HUMAN, "--visual", f"A|{BOARD}#a",
                                   "--visual", f"B|{LAN}#b", "--visual", f"現在|{BOARD}#now"))

    def test_links_without_a_letter_and_external_links_are_not_checked(self):
        self.example()
        result = self.ask(SECTION, *HUMAN, "--visual", f"完整報告|{BOARD}",
                          "--visual", BOARD + "#c", "--visual", "A|https://example.com/pick/#c",
                          "--visual", "B|https://board.example/pick/#c",
                          "--visual", "B|http://lan.example:9000/pick/#c")
        self.assert_asked(result)

    def test_single_version_and_unversioned_pages_are_not_checked(self):
        self.page(("c", "丙"), name="one")
        self.page(name="plain")
        (self.site / "custom").mkdir()
        (self.site / "custom/index.html").write_text(
            '<!doctype html><nav><button data-variant="b">方案 B</button>'
            '<button data-variant="a">方案 A</button></nav>'
            "<script>x='<section data-variant=\"z\">'</script>")
        (self.site / "pick").mkdir()
        (self.site / "pick/shot.png").write_bytes(b"png")
        for url in ("https://pages.example/one/#zz", "https://pages.example/plain/",
                    "https://pages.example/custom/#list", PUBLIC + "shot.png"):
            with self.subTest(url=url):
                self.assert_asked(self.upsert_link(url))

    def test_existing_questions_are_not_rechecked(self):
        self.example("A 直打開關")
        self.assert_asked(self.ask_link(BOARD + "#c"))
        self.example()
        result = self.ask(SECTION, *HUMAN, question_id="Q2")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Q1 · r1 · 待答", self.questions.read_text())


class UnreadableTests(DemoVisualCase):
    def test_a_page_that_cannot_be_read_only_warns(self):
        (self.site / "empty").mkdir()
        (self.site / "folder/index.html").mkdir(parents=True)
        for url in ("https://pages.example/gone/#a", "https://pages.example/empty/#a",
                    "https://pages.example/folder/#a", "https://pages.example/",
                    f"http://lan.example:7111/gone/?k={KEY}#a"):
            with self.subTest(url=url.replace(KEY, "<key>")):
                self.assert_asked(self.upsert_link(url), warned="option A")

    def test_names_that_leave_the_demo_folder_are_never_read(self):
        outside = self.demos / "outside"
        outside.mkdir()
        (outside / "index.html").write_text(
            '<section data-variant="a" data-title="丙"></section>'
            '<section data-variant="b" data-title="丁"></section>')
        self.example()
        (self.site / "link").symlink_to(outside)
        (self.site / "pick/out.html").symlink_to(outside / "index.html")
        for path in ("../outside/", "%2e%2e/outside/", "..%2Foutside/", "pick/../../outside/",
                     "pick/%2e%2e/%2e%2e/outside/", "pick/..%2F..%2Foutside%2Findex.html",
                     "link/", "pick/out.html", "%00/"):
            for base in ("https://pages.example/", "https://board.example/demo/"):
                with self.subTest(url=base + path):
                    self.assert_asked(self.upsert_link(f"{base}{path}#a"), warned="option A")

    def test_missing_or_broken_settings_only_warn(self):
        self.example()
        for name, text in (("absent", None), ("broken", "{"), ("list", "[]"),
                           ("bad-port", '{"host": "lan.example", "port": "x"}')):
            with self.subTest(settings=name):
                path = self.root / f"{name}.json"
                if text is not None:
                    path.write_text(text)
                self.env["DEMO_CONFIG"] = str(path)
                self.assert_asked(self.upsert_link(LAN + "#c"), warned="settings")

    def test_an_incomplete_setting_still_checks_the_other_addresses(self):
        self.example()
        self.configure(board="https://board.example", data=str(self.demos))
        self.assert_refused(self.upsert_link(BOARD + "#c"), "丙 直打開關")
        self.assert_asked(self.upsert_link(LAN + "#c"), warned="settings")


class SettingsTests(DemoVisualCase):
    def test_environment_overrides_the_settings_file(self):
        self.example()
        self.configure(host="wrong.example", port=1, board="https://wrong.example",
                       data=str(self.root / "wrong"))
        self.env.update(DEMO_HOST="lan.example", DEMO_PORT="7111",
                        DEMO_BOARD="https://board.example", DEMO_DATA=str(self.demos))
        for url in (BOARD + "#c", LAN + "#c"):
            self.assert_refused(self.upsert_link(url), "丙 直打開關")

    def test_the_demo_address_is_the_one_the_board_service_is_given(self):
        self.example()
        self.unit("lat-board.service",
                  "[Service]\nEnvironment=LAT_BOARD_DEMO_URL=https://old.example\n")
        self.unit("lat-board.service.d/z.conf",
                  '[Service]\nEnvironment="PORT=7100" "LAT_BOARD_DEMO_URL=https://new.example"\n')
        self.assert_refused(self.upsert_link("https://new.example/pick/#c"), "丙 直打開關")
        self.assert_asked(self.upsert_link("https://old.example/pick/#c"))
        self.env["LAT_BOARD_DEMO_URL"] = "https://env.example"
        self.assert_refused(self.upsert_link("https://env.example/pick/#c"), "丙 直打開關")

    def test_a_board_under_a_path_keeps_its_prefix(self):
        self.example()
        self.configure(board="https://host.example/lat/", data=str(self.demos))
        self.assert_refused(self.upsert_link("https://host.example/lat/demo/pick/#c"),
                            "丙 直打開關")


if __name__ == "__main__":
    unittest.main()
