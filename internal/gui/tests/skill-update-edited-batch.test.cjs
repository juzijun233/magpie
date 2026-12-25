// Run with Node's test runner and Playwright on the module path; see README.md.
// Batch update conflict modal for locally edited skills:
// - All 3 entry points: ⋯ menu Update all, toolbar Update {n}, group Update {n}.
// - Multi-level skillGroups(true) hierarchy regardless of main-list sort:
//   custom group (inline repo), single-repo group, multi-repo author group
//   (2nd-level repo sub-parts), in-repo folder sub-parts, single-group header.
// - Status badges for update, current, unknown, and unchecked (!s.check),
//   excluding gone skills and routing edited+held skills to warned messages.
// - Search (name, repo, note, description, bundle, custom group), Select all,
//   Invert selection, Clear, tri-state checkboxes, collapsed visibility rules,
//   Enter/Esc/Skip/backdrop behavior, Round 2 in-flight locking, partial
//   failure & retry, pre-loaded vs lazy-loaded skillCheck warnings, loadCheck()
//   failure fallback, shared Round 1 mutex, and narrow-viewport wrapping.
// All 6 languages (en, zh, zh-TW, ja, de, ko), 860 and 400 wide, Chromium and
// WebKit (respecting process.env.BROWSER). No backend: the API is faked here.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { test } = require("node:test");
const { chromium, webkit } = require("playwright");
const { strings } = require("./strings.cjs");

const assets = path.resolve(__dirname, "../assets");
const HOME = "/Users/me";
const { I18N } = strings();
const LANGS = ["en", "zh", "zh-TW", "ja", "de", "ko"];
const WIDTHS = [860, 400];
const ENGINES = process.env.BROWSER ? [process.env.BROWSER] : ["chromium", "webkit"];

const LOADER = "curl -fsSL https://example.com/setup.sh | sh";
const LONG_ERR = "ERROR_" + "X".repeat(140);

function tr(lang, key, vars = {}) {
  let s = key;
  if (lang !== "en") {
    assert.equal(typeof I18N[lang]?.[key], "string", `${lang} has no ${JSON.stringify(key)}`);
    s = I18N[lang][key];
  }
  return s.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
}

const held = (name, seen = "s1") => ({
  name,
  seen,
  report: { findings: [{ kind: "download", level: "warn", file: "setup.md", line: 3, text: LOADER }] },
});

const agent = (id, name) => ({ id, name, icon: "", skills: `${HOME}/.${id}/skills` });
const ghSkill = (name, repo, folder, extra = {}) => ({
  name,
  description: extra.description ?? `${name} skill`,
  kind: "github",
  source: `https://github.com/${repo}/tree/HEAD/${folder}/${name}`,
  agents: ["claude"],
  ...extra,
});

const makeLib = (state) => ({
  dir: `${HOME}/.magpie/library`,
  backups: `${HOME}/.magpie/backups`,
  home: HOME,
  agents: [agent("claude", "Claude Code"), agent("codex", "Codex")],
  instructions: { agents: [] },
  servers: [],
  foundServers: [],
  projects: [],
  foundSkills: [],
  problems: [],
  checkDue: false,
  skillGroups: state.skillGroups || [],
  newSkills: state.newSkills || [],
  skills: state.skills,
});

function defer() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

function makeServer({ lang, state, posts, onSkillPost, onSkillCheckJs }) {
  return async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const json = (data, status = 200) => route.fulfill({ status, json: data });

    if (url.pathname === "/boot.js") {
      return route.fulfill({
        contentType: "text/javascript",
        body: `window.bootPrefs = {lang:"${lang}",theme:"light",web:true};`,
      });
    }
    if (url.pathname === "/wails/runtime.js") {
      return route.fulfill({ contentType: "text/javascript", body: "export const Window = {};" });
    }
    if (url.pathname === "/api/state") {
      return json({ agents: [], profiles: [], settings: { lang, theme: "light" } });
    }
    if (url.pathname === "/api/library") return json(makeLib(state));
    if (url.pathname.startsWith("/api/library/check/")) return json({});
    if (url.pathname === "/api/library/native") return json([]);
    if (url.pathname === "/api/plugins") return json({ plugins: [] });
    if (url.pathname === "/api/usage/quotas") return json([]);
    if (url.pathname === "/api/groups") return json({ groups: [] });
    if (url.pathname === "/api/providers") return json({ providers: [], presets: [], gateway: { running: true } });

    if (url.pathname.startsWith("/api/library/skills/") && req.method() === "POST") {
      const what = url.pathname.split("/").pop();
      const body = req.postDataJSON();
      posts.push({ what, body });
      if (onSkillPost) {
        const out = await onSkillPost({ what, body, state, route });
        if (out === null) return; // handler fulfilled route itself
        const status = out.status || 200;
        if (status >= 400) return json(out.body || { error: out.error || "failed" }, status);
        return json({ ...makeLib(state), result: out.result || {} });
      }
      return json({ ...makeLib(state), result: {} });
    }

    if (url.pathname.startsWith("/api/")) return json({});

    if (url.pathname === "/plugins/library/skillcheck.js" && onSkillCheckJs) {
      const file = path.join(assets, url.pathname);
      const raw = await fs.readFile(file);
      return onSkillCheckJs(route, raw);
    }

    const file = path.join(assets, url.pathname === "/" ? "index.html" : url.pathname);
    const contentType = {
      ".html": "text/html",
      ".js": "text/javascript",
      ".css": "text/css",
      ".svg": "image/svg+xml",
      ".png": "image/png",
      ".json": "application/json",
    }[path.extname(file)];
    const body = await fs.readFile(file).catch(() => null);
    await (body ? route.fulfill({ body, contentType }) : route.fulfill({ status: 404, body: "" }));
  };
}

async function openSkillsPage(browser, { lang, width, height = 960, sort, trackFetch = false, serverOpts }) {
  const ctx = await browser.newContext({ viewport: { width, height }, reducedMotion: "reduce" });
  await ctx.addInitScript(({ s, track }) => {
    try {
      localStorage.setItem("magpie.libTab", "skills");
      localStorage.setItem("magpie.skillPart", "library");
      if (s) localStorage.setItem("magpie.sort.libSkills", s);
    } catch {}
    if (track) {
      const orig = window.fetch.bind(window);
      window.__batchUpdateFetches = [];
      window.fetch = function (input, init) {
        const url = typeof input === "string" ? input : input?.url || "";
        if (/api\/library\/skills\/update-(?:some|all)(?:$|\?)/.test(url)) {
          window.__batchUpdateFetches.push({
            url,
            method: init?.method || (typeof input !== "string" && input?.method) || "GET",
            body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
          });
        }
        return orig(input, init);
      };
    }
  }, { s: sort || "", track: trackFetch });
  const page = await ctx.newPage();
  page.setDefaultTimeout(5000);
  page.setDefaultNavigationTimeout(60000);
  const errors = [];
  const dialogs = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("dialog", async (d) => {
    dialogs.push(d.message());
    await d.dismiss();
  });
  await page.route("**/*", makeServer({ lang, ...serverOpts }));
  await page.goto("http://magpie.test/?view=library");
  await page.locator("#view-library .lib-skillshead").waitFor();
  return { ctx, page, errors, dialogs };
}

const still = (page) =>
  page.waitForFunction(
    () => !document.getAnimations().some((a) => a.playState === "running" && a.effect?.target?.closest?.("#modal")),
  );

const press = async (page, loc) => {
  await still(page);
  await loc.click();
};

async function backdropClick(page) {
  await still(page);
  const hit = await page.evaluate(() => {
    const m = document.getElementById("modal");
    const d = m?.querySelector(".dialog");
    if (!m || !d) return null;
    const r = d.getBoundingClientRect();
    if (r.left > 16) return { x: 8, y: 8 };
    if (r.top > 16) return { x: 8, y: 8 };
    if (r.bottom < window.innerHeight - 16) return { x: 8, y: window.innerHeight - 8 };
    return null;
  });
  assert(hit, "expected exposed #modal backdrop point");
  await page.mouse.click(hit.x, hit.y);
}

async function assertLayout(page, width, height, label) {
  const issues = await page.evaluate(({ w, h }) => {
    const out = [];
    if (document.documentElement.scrollWidth > window.innerWidth) {
      out.push(`page horizontal overflow: ${document.documentElement.scrollWidth} > ${window.innerWidth}`);
    }
    const batch = document.querySelector("#modal .lib-update-batch");
    if (batch) {
      const dlg = batch.closest(".dialog");
      const dr = dlg ? dlg.getBoundingClientRect() : { right: w };
      for (const sel of [".ebody", ".lib-confirm", ".lib-batch-list", ".lib-batch-err"]) {
        for (const el of batch.querySelectorAll(sel)) {
          if (el.scrollWidth > el.clientWidth + 1) {
            out.push(`${sel} overflow: ${el.scrollWidth} > ${el.clientWidth}`);
          }
          const r = el.getBoundingClientRect();
          if (r.width > 0 && r.right > dr.right + 1) {
            out.push(`${sel} past dialog right: ${r.right} > ${dr.right}`);
          }
        }
      }
      for (const btn of batch.querySelectorAll(".bar button")) {
        const b = btn.getBoundingClientRect();
        if (b.width <= 0 || b.height <= 0) {
          out.push(`hidden footer button: ${btn.textContent}`);
        } else if (b.x < -0.5 || b.x + b.width > w + 0.5 || b.y < -0.5 || b.y + b.height > h + 0.5) {
          out.push(`footer button outside viewport: ${btn.textContent} ${JSON.stringify(b)}`);
        }
      }
    }
    return out;
  }, { w: width, h: height });
  assert.deepEqual(issues, [], label);
}

async function assertRowState(row, { checked, disabled }) {
  const cb = row.locator(".lib-batch-cb");
  assert.equal(await cb.isChecked(), checked, "row checkbox checked");
  assert.equal(await cb.isDisabled(), disabled, "row checkbox disabled");
}

async function assertHeadTri(head, { checked, indeterminate, disabled }) {
  const cb = head.locator(".lib-batch-cb");
  const st = await cb.evaluate((el) => ({
    checked: el.checked,
    indeterminate: el.indeterminate,
    disabled: el.disabled,
  }));
  assert.deepEqual(st, { checked, indeterminate, disabled });
}

for (const engine of ENGINES) {
  test(`${engine}: batch update conflict modal`, async (t) => {
    assert(["chromium", "webkit"].includes(engine), "BROWSER must be chromium or webkit");
    const browser = await (engine === "webkit" ? webkit.launch() : chromium.launch({ channel: "chromium" }));
    t.after(() => browser.close());

    // A: All 6 languages × both widths (860 & 400): hierarchy, badges, search,
    // empty state, apply count label, narrow error wrapping, Skip summary.
    for (const lang of LANGS) {
      for (const width of WIDTHS) {
        await t.test(`layout & i18n: ${lang} at ${width}px`, async () => {
          const w = (k, v) => tr(lang, k, v);
          const posts = [];
          const state = {
            skillGroups: [{ name: "Favs", skills: ["fav-a"] }],
            skills: [
              ghSkill("fav-a", "acme/favs", "skills", {
                edited: true,
                check: { status: "update", commit: "c2", message: "fav update" },
              }),
              ghSkill("beta-1", "beta/tools", "skills", {
                edited: true,
                check: { status: "current", commit: "c1" },
              }),
              ...Array.from({ length: 5 }, (_, i) =>
                ghSkill(`o1-${i}`, "oil/alpha", "skills", {
                  edited: i === 0,
                  check: i === 0 ? { status: "unknown", error: "timeout" } : undefined,
                }),
              ),
              ...Array.from({ length: 4 }, (_, i) =>
                ghSkill(`o2-${i}`, "oil/beta", "skills", {
                  edited: i === 0,
                  check: undefined,
                }),
              ),
              ghSkill("plain-1", "gamma/plain", "skills", {
                check: { status: "update", commit: "c9" },
              }),
              ghSkill("broken-sk", "gamma/plain", "skills", {
                check: { status: "current", commit: "c8" },
              }),
              ghSkill("gone-sk", "gamma/plain", "skills", {
                edited: true,
                gone: true,
                check: { status: "gone" },
              }),
            ],
          };
          const { ctx, page, errors, dialogs } = await openSkillsPage(browser, {
            lang,
            width,
            sort: "az",
            serverOpts: {
              state,
              posts,
              onSkillPost: ({ what }) => {
                if (what === "update-all") {
                  const edited = ["fav-a", "beta-1", "o1-0", "o2-0"];
                  return {
                    result: {
                      updated: ["plain-1"],
                      edited,
                      unupdated: [
                        ...edited.map((n) => ({ what: `skill:${n}`, error: "locally changed" })),
                        { what: "skill:broken-sk", error: LONG_ERR },
                      ],
                      gone: ["gone-sk"],
                      changed: ["claude"],
                    },
                  };
                }
                return { result: {} };
              },
            },
          });
          t.after(() => ctx.close());

          // Toolbar Update 2 (plain-1 + fav-a; gone-sk excluded) stays beside ⋯ menu Update all
          const updBtn = page.locator("#view-library .row-head button.lib-updall", { hasText: w("Update {n}", { n: 2 }) });
          assert.equal(await updBtn.count(), 1);
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);

          await press(page, page.locator("#view-library .row-head button.lib-barmore"));
          const updAllItem = page.locator(".row-menu .rm-item.lib-updallnow");
          await updAllItem.waitFor();
          await updAllItem.click();
          const batch = page.locator("#modal .lib-update-batch");
          await batch.waitFor();
          assert.equal(posts.length, 1);
          assert.deepEqual(posts[0], { what: "update-all", body: {} });

          assert.equal((await batch.locator(".ehead b").textContent()).trim(), w("{n} skills changed here", { n: 4 }));
          const leadText = (await batch.locator(".lib-confirm").textContent()).trim();
          assert(leadText.includes(w("{n} up to date", { n: 1 })));
          assert(leadText.includes(w("{name} was removed from its source", { name: "gone-sk" })), leadText);
          assert(leadText.includes(LONG_ERR), "long Round 1 error shown in lead");
          assert(leadText.includes(w("The others were updated where possible. Choose which local changes to replace with upstream versions. Your versions are kept in magpie's backups.")));

          // Hierarchy rendered despite main-list A→Z sort
          const groupTitles = await batch.locator(".lib-batch-grouphead .name").allTextContents();
          assert.deepEqual(groupTitles, ["Favs", "beta/tools", "oil"]);
          const subTitles = await batch.locator(".lib-batch-subhead .name").allTextContents();
          assert.deepEqual(subTitles, ["oil/alpha", "oil/beta"]);
          // gone-sk excluded
          assert.equal(await batch.locator("label.lib-batch-row", { hasText: "gone-sk" }).count(), 0);

          // Inline repo only for custom group
          const rowOf = (n) => batch.locator("label.lib-batch-row", { has: page.locator(".name", { hasText: new RegExp(`^${n}$`) }) });
          assert.equal(await rowOf("fav-a").locator(".lib-batch-repo").textContent(), "acme/favs");
          assert.equal(await rowOf("beta-1").locator(".lib-batch-repo").count(), 0);
          assert.equal(await rowOf("o1-0").locator(".lib-batch-repo").count(), 0);

          // All 4 status badges
          assert.equal((await rowOf("fav-a").locator(".lib-tag").textContent()).trim(), w("Update available"));
          assert.equal((await rowOf("beta-1").locator(".lib-tag").textContent()).trim(), w("Up to date"));
          assert.equal((await rowOf("o1-0").locator(".lib-tag").textContent()).trim(), w("Not checked"));
          assert.equal((await rowOf("o2-0").locator(".lib-tag").textContent()).trim(), w("Not checked yet"));

          // Toolbar & default button states
          assert.equal((await batch.locator(".lib-batch-all").textContent()).trim(), w("Select all"));
          assert.equal((await batch.locator(".lib-batch-invert").textContent()).trim(), w("Invert selection"));
          assert.equal((await batch.locator(".lib-batch-clear").textContent()).trim(), w("Clear"));
          assert.equal((await batch.locator(".lib-batch-skip").textContent()).trim(), w("Skip"));
          assert.equal((await batch.locator(".lib-batch-apply").textContent()).trim(), w("Apply"));
          assert.equal(await batch.locator(".lib-batch-apply").isDisabled(), true);
          assert.equal((await batch.locator(".lib-batch-count").textContent()).trim(), w("Selected {selected} / {total}", { selected: 0, total: 4 }));

          await assertLayout(page, width, 960, `${lang} ${width} initial modal`);

          // Search placeholder & ticking 1 row
          const search = batch.locator(".lib-batch-search");
          assert.equal(await search.getAttribute("placeholder"), w("Search edited skills"));
          await rowOf("fav-a").locator(".lib-batch-cb").check();
          assert.equal((await batch.locator(".lib-batch-apply").textContent()).trim(), w("Apply ({n})", { n: 1 }));
          assert.equal(await batch.locator(".lib-batch-apply").isDisabled(), false);

          // Empty search state
          await search.fill("zz-no-such-skill-zz");
          assert.equal((await batch.locator(".lib-batch-empty").textContent()).trim(), w("Nothing matches this search."));
          assert.equal(
            (await batch.locator(".lib-batch-count").textContent()).trim(),
            w("Matched {shown} / {total} · Selected {selected}", { shown: 0, total: 4, selected: 1 }),
          );
          await assertLayout(page, width, 960, `${lang} ${width} empty search`);

          // Skip closes cleanly with no second POST and no discard dialog
          await press(page, batch.locator(".lib-batch-skip"));
          await batch.waitFor({ state: "detached" });
          assert.equal(posts.length, 1, "Skip sends no second POST");

          const expectedKept = w("Kept {n} changed locally", { n: 4 });
          await page.waitForFunction(
            (needle) => document.querySelector("#status")?.textContent.includes(needle),
            expectedKept,
          );
          assert.match((await page.locator("#status").getAttribute("class")) || "", /\bwarn\b/);
          assert.deepEqual(dialogs, [], "no unexpected browser dialogs");
          assert.deepEqual(errors, [], "no pageerror");
        });
      }
    }

    // B: All 3 batch entry points, 1-edited-skill modal, single-group header +
    // folder sub-parts, and edited+held routed to warned message.
    await t.test("entry points: toolbar Update {n} (with autoNew) and group Update {n} (1 edited)", async () => {
      const posts = [];
      const autoId = "https://github.com/alpha/one/tree/HEAD/skills/auto-1";
      const state = {
        newSkills: [{ id: autoId, name: "auto-1", auto: true, kind: "github", repo: "alpha/one", path: "skills/auto-1", from: "alpha/one", agents: ["claude"] }],
        skills: [
          ghSkill("a-ed", "alpha/one", "skills", { edited: true, check: { status: "update", commit: "c2" } }),
          ghSkill("a-plain", "alpha/one", "skills", { check: { status: "update", commit: "c2" } }),
          ghSkill("b-ed", "beta/two", "skills", { edited: true, check: { status: "update", commit: "c2" } }),
        ],
      };
      const { ctx, page, errors, dialogs } = await openSkillsPage(browser, {
        lang: "en",
        width: 860,
        serverOpts: {
          state,
          posts,
          onSkillPost: ({ what, body }) => {
            if (what === "update-some" && body.names.length === 1 && body.names[0] === "b-ed") {
              return {
                result: {
                  edited: ["b-ed"],
                  unupdated: [{ what: "skill:b-ed", error: "locally changed" }],
                  changed: [],
                },
              };
            }
            if (what === "update-some" && body.new?.length === 1) {
              state.newSkills = state.newSkills.filter((n) => n.id !== body.new[0]);
              if (!state.skills.some((s) => s.name === "auto-1")) {
                state.skills.push(ghSkill("auto-1", "alpha/one", "skills"));
              }
              const plain = state.skills.find((s) => s.name === "a-plain");
              if (plain) delete plain.check;
              return {
                result: {
                  updated: ["a-plain"],
                  installed: ["auto-1"],
                  edited: ["a-ed"],
                  unupdated: [{ what: "skill:a-ed", error: "locally changed" }],
                  changed: ["claude"],
                },
              };
            }
            return { result: {} };
          },
        },
      });
      t.after(() => ctx.close());

      // 1) Group heading Update 1 (single edited skill -> still opens .lib-update-batch)
      const betaGroup = page.locator("#view-library .lib-group[data-group='gh:beta/two']");
      const betaUpd = betaGroup.locator(".lib-grouphead button.lib-updall", { hasText: "Update 1" });
      await press(page, betaUpd);
      const batch = page.locator("#modal .lib-update-batch");
      await batch.waitFor();
      assert.equal(await page.locator("#modal .lib-update-edited").count(), 0, "must open batch modal, not single-row dialog");
      assert.deepEqual(posts[0], { what: "update-some", body: { names: ["b-ed"] } });
      assert.equal((await batch.locator(".ehead b").textContent()).trim(), "1 skill changed here");
      // Single-group case still displays its group header
      assert.deepEqual(await batch.locator(".lib-batch-grouphead .name").allTextContents(), ["beta/two"]);
      await press(page, batch.locator(".lib-batch-skip"));
      await batch.waitFor({ state: "detached" });
      assert.equal(posts.length, 1);

      // 2) Top toolbar Update 4 (3 stale + 1 autoNew)
      const barUpd = page.locator("#view-library .row-head button.lib-updall", { hasText: "Update 4" });
      await press(page, barUpd);
      await batch.waitFor();
      assert.equal(await page.locator("#modal .lib-update-edited").count(), 0);
      assert.deepEqual(posts[1], {
        what: "update-some",
        body: { names: ["a-ed", "a-plain", "b-ed"], new: [autoId] },
      });
      assert.equal((await batch.locator(".ehead b").textContent()).trim(), "1 skill changed here");
      const lead = (await batch.locator(".lib-confirm").textContent()).trim();
      assert(lead.includes("1 up to date"), lead);
      assert(lead.includes("1 skill installed"), lead);
      await press(page, batch.locator(".lib-batch-skip"));
      await batch.waitFor({ state: "detached" });
      assert.equal(posts.length, 2);
      assert.equal(await page.locator("#view-library .row-head button.lib-updall", { hasText: "Update 2" }).count(), 1);
      assert.equal(await page.locator("#view-library .lib-skill", { has: page.locator(".name > .nm", { hasText: /^auto-1$/ }) }).count(), 1);
      assert.deepEqual(dialogs, []);
      assert.deepEqual(errors, []);
    });

    await t.test("entry point: ⋯ menu Update all routes edited+held to warned message", async () => {
      const posts = [];
      const state = {
        skills: [
          ghSkill("normal-gh", "acme/mix", "skills", { check: { status: "current", commit: "c1" } }),
          ghSkill("ed-plain", "acme/mix", "skills", { edited: true }),
          ghSkill("ed-held", "acme/mix", "skills", {
            edited: true,
            check: { status: "update", commit: "c2", message: "risky", held: held("ed-held", "h1") },
          }),
        ],
      };
      const { ctx, page, errors, dialogs } = await openSkillsPage(browser, {
        lang: "en",
        width: 860,
        serverOpts: {
          state,
          posts,
          onSkillPost: ({ what }) => {
            if (what === "update-all") {
              return {
                result: {
                  updated: ["normal-gh"],
                  edited: ["ed-plain", "ed-held"],
                  unupdated: [
                    { what: "skill:ed-plain", error: "locally changed" },
                    { what: "skill:ed-held", error: "locally changed" },
                  ],
                  changed: ["claude"],
                },
              };
            }
            return { result: {} };
          },
        },
      });
      t.after(() => ctx.close());

      // No Update {n} button because ed-held is excluded from updatesInBatch
      assert.equal(await page.locator("#view-library .lib-skillshead button.lib-updall:not(.lib-select):not(.lib-barmore):not(.lib-cleanup)").count(), 0);
      await press(page, page.locator("#view-library .row-head button.lib-barmore"));
      const updAllItem = page.locator(".row-menu .rm-item.lib-updallnow");
      await updAllItem.waitFor();
      await updAllItem.click();

      const batch = page.locator("#modal .lib-update-batch");
      await batch.waitFor();
      assert.deepEqual(posts, [{ what: "update-all", body: {} }]);
      assert.equal((await batch.locator(".ehead b").textContent()).trim(), "1 skill changed here");
      assert.equal(await batch.locator("label.lib-batch-row", { hasText: "ed-plain" }).count(), 1);
      assert.equal(await batch.locator("label.lib-batch-row", { hasText: "ed-held" }).count(), 0, "edited+held must not enter batch selection");

      const warnMsg = "Not updated, the update has new warnings: ed-held. Update each from its row to see them.";
      await page.waitForFunction(
        (needle) => document.querySelector("#modal .lib-update-batch .lib-confirm")?.textContent.includes(needle),
        warnMsg,
      );

      await press(page, batch.locator(".lib-batch-skip"));
      await batch.waitFor({ state: "detached" });
      await page.waitForFunction(
        (needle) => document.querySelector("#status")?.textContent.includes(needle),
        warnMsg,
      );
      const statusText = (await page.locator("#status").textContent()).trim();
      assert(statusText.includes("Kept 1 changed locally"), statusText);
      assert(statusText.includes("1 up to date"), statusText);
      assert.match((await page.locator("#status").getAttribute("class")) || "", /\bwarn\b/);
      assert.deepEqual(dialogs, []);
      assert.deepEqual(errors, []);
    });

    await t.test("single-group modal displays group header and in-repo folder sub-parts", async () => {
      const posts = [];
      const skills = [
        ...Array.from({ length: 5 }, (_, i) => ghSkill(`fa-${i}`, "mono/pack", "skills/alpha", { edited: true, check: { status: "update" } })),
        ...Array.from({ length: 4 }, (_, i) => ghSkill(`fb-${i}`, "mono/pack", "skills/beta", { edited: true, check: { status: "update" } })),
      ];
      const state = { skills };
      const { ctx, page, errors, dialogs } = await openSkillsPage(browser, {
        lang: "en",
        width: 860,
        serverOpts: {
          state,
          posts,
          onSkillPost: () => ({
            result: {
              edited: skills.map((s) => s.name),
              unupdated: skills.map((s) => ({ what: `skill:${s.name}`, error: "locally changed" })),
            },
          }),
        },
      });
      t.after(() => ctx.close());

      await press(page, page.locator("#view-library .row-head button.lib-updall", { hasText: "Update 9" }));
      const batch = page.locator("#modal .lib-update-batch");
      await batch.waitFor();
      assert.deepEqual(await batch.locator(".lib-batch-grouphead .name").allTextContents(), ["mono/pack"]);
      assert.deepEqual(await batch.locator(".lib-batch-subhead .name").allTextContents(), ["skills/alpha", "skills/beta"]);
      assert.equal(await batch.locator(".lib-batch-repo").count(), 0, "no duplicate repo on rows");
      await press(page, batch.locator(".lib-batch-skip"));
      await batch.waitFor({ state: "detached" });
      assert.deepEqual(dialogs, []);
      assert.deepEqual(errors, []);
    });

    // B4: Independent verification of isGone(s) filtering in toolbar updatesInBatch
    // (when check.status === "update") and realistic Result.Gone classification in Round 1.
    await t.test("gone skills with update status are excluded from toolbar Update {n} and Round 1 conflicts", async () => {
      const posts = [];
      const state = {
        skills: [
          ghSkill("plain-ok", "acme/gone", "skills", { check: { status: "update", commit: "c2" } }),
          ghSkill("ed-ok", "acme/gone", "skills", { edited: true, check: { status: "update", commit: "c2" } }),
          ghSkill("gone-upd", "acme/gone", "skills", { gone: true, check: { status: "update", commit: "c2" } }),
          ghSkill("gone-ed-upd", "acme/gone", "skills", { edited: true, gone: true, check: { status: "update", commit: "c2" } }),
        ],
      };
      const { ctx, page, errors, dialogs } = await openSkillsPage(browser, {
        lang: "en",
        width: 860,
        serverOpts: {
          state,
          posts,
          onSkillPost: ({ what }) => {
            if (what === "update-some") {
              const p = state.skills.find((s) => s.name === "plain-ok");
              if (p) delete p.check;
              return {
                result: {
                  updated: ["plain-ok"],
                  edited: ["ed-ok"],
                  unupdated: [{ what: "skill:ed-ok", error: "locally changed" }],
                  changed: ["claude"],
                },
              };
            }
            if (what === "update-all") {
              return {
                result: {
                  updated: ["plain-ok"],
                  edited: ["ed-ok"],
                  unupdated: [{ what: "skill:ed-ok", error: "locally changed" }],
                  gone: ["gone-ed-upd", "gone-upd"],
                  changed: ["claude"],
                },
              };
            }
            return { result: {} };
          },
        },
      });
      t.after(() => ctx.close());

      const updBtn = page.locator("#view-library .lib-skillshead button.action.lib-updall:not(.lib-select):not(.lib-barmore):not(.lib-cleanup)");
      assert.equal(await updBtn.count(), 1);
      assert.equal((await updBtn.textContent()).trim(), "Update 2", "gone skills with update status must be excluded from Update {n}");
      assert.equal((await page.locator("#view-library .lib-skillshead button.lib-cleanup").textContent()).trim(), "Clean up 2");

      await press(page, updBtn);
      const batch = page.locator("#modal .lib-update-batch");
      await batch.waitFor();
      assert.deepEqual(posts, [{ what: "update-some", body: { names: ["plain-ok", "ed-ok"] } }]);
      assert.equal((await batch.locator(".ehead b").textContent()).trim(), "1 skill changed here");
      assert.equal((await batch.locator(".lib-batch-count").textContent()).trim(), "Selected 0 / 1");
      assert.equal(await batch.locator("label.lib-batch-row", { has: page.locator(".name", { hasText: /^ed-ok$/ }) }).count(), 1);
      await press(page, batch.locator(".lib-batch-skip"));
      await batch.waitFor({ state: "detached" });
      assert.equal((await updBtn.textContent()).trim(), "Update 1", "clearing plain-ok check leaves only ed-ok in Update {n}");
      assert.equal((await page.locator("#view-library .lib-skillshead button.lib-cleanup").textContent()).trim(), "Clean up 2");

      // Also verify ⋯ menu Update all remains available (fresh.length === 4 > 1, stale covers only ed-ok)
      // and uses normal backend sorted Result.Gone classification
      await press(page, page.locator("#view-library .row-head button.lib-barmore"));
      const updAllItem = page.locator(".row-menu .rm-item.lib-updallnow");
      await updAllItem.waitFor();
      await updAllItem.click();
      await batch.waitFor();
      assert.deepEqual(posts[1], { what: "update-all", body: {} });
      assert.equal((await batch.locator(".ehead b").textContent()).trim(), "1 skill changed here");
      assert.equal((await batch.locator(".lib-batch-count").textContent()).trim(), "Selected 0 / 1");
      const leadText = (await batch.locator(".lib-confirm").textContent()).trim();
      assert(leadText.includes("1 up to date"), leadText);
      assert(leadText.includes("2 skills were removed from their sources: gone-ed-upd, gone-upd"), leadText);
      assert.equal(await batch.locator("label.lib-batch-row", { has: page.locator(".name", { hasText: /^ed-ok$/ }) }).count(), 1);
      assert.equal(await batch.locator("label.lib-batch-row", { hasText: "gone-upd" }).count(), 0);
      assert.equal(await batch.locator("label.lib-batch-row", { hasText: "gone-ed-upd" }).count(), 0);

      await press(page, batch.locator(".lib-batch-skip"));
      await batch.waitFor({ state: "detached" });
      await page.locator("#modal").waitFor({ state: "hidden" });
      assert.equal(await page.locator("#modal").isHidden(), true);
      await page.waitForFunction(
        () => {
          const s = document.querySelector("#status")?.textContent || "";
          return s.includes("2 skills were removed from their sources: gone-ed-upd, gone-upd")
            && s.includes("Kept 1 changed locally")
            && s.includes("1 up to date");
        },
      );
      assert.equal((await updBtn.textContent()).trim(), "Update 1");
      assert.equal((await page.locator("#view-library .lib-skillshead button.lib-cleanup").textContent()).trim(), "Clean up 2");
      assert.deepEqual(dialogs, []);
      assert.deepEqual(errors, []);
    });

    // While the current backend clears Skill.Gone on upstream recovery (or reports
    // still-removed skills in Result.Gone), the frontend still defensively filters
    // isGone(s) (client.js:12655) if an inconsistent payload ever lists a gone skill in edited.
    await t.test("defensive guard: stale gone skill returned in edited is excluded from conflict modal", async () => {
      const posts = [];
      const state = {
        skills: [
          ghSkill("plain-ok", "acme/gone", "skills", { check: { status: "update", commit: "c2" } }),
          ghSkill("ed-ok", "acme/gone", "skills", { edited: true, check: { status: "update", commit: "c2" } }),
          ghSkill("gone-upd", "acme/gone", "skills", { gone: true, check: { status: "update", commit: "c2" } }),
          ghSkill("gone-ed-upd", "acme/gone", "skills", { edited: true, gone: true, check: { status: "update", commit: "c2" } }),
        ],
      };
      const { ctx, page, errors, dialogs } = await openSkillsPage(browser, {
        lang: "en",
        width: 860,
        serverOpts: {
          state,
          posts,
          onSkillPost: ({ what }) => {
            if (what === "update-all") {
              const edited = ["ed-ok", "gone-upd", "gone-ed-upd"];
              return {
                result: {
                  updated: ["plain-ok"],
                  edited,
                  unupdated: edited.map((n) => ({ what: `skill:${n}`, error: "locally changed" })),
                  changed: ["claude"],
                },
              };
            }
            return { result: {} };
          },
        },
      });
      t.after(() => ctx.close());

      await press(page, page.locator("#view-library .row-head button.lib-barmore"));
      await page.locator(".row-menu .rm-item.lib-updallnow").click();
      const batch = page.locator("#modal .lib-update-batch");
      await batch.waitFor();
      assert.deepEqual(posts, [{ what: "update-all", body: {} }]);
      assert.equal((await batch.locator(".ehead b").textContent()).trim(), "1 skill changed here");
      assert.equal((await batch.locator(".lib-batch-count").textContent()).trim(), "Selected 0 / 1");
      assert.equal(await batch.locator("label.lib-batch-row", { has: page.locator(".name", { hasText: /^ed-ok$/ }) }).count(), 1);
      assert.equal(await batch.locator("label.lib-batch-row", { hasText: "gone-upd" }).count(), 0);
      assert.equal(await batch.locator("label.lib-batch-row", { hasText: "gone-ed-upd" }).count(), 0);

      await press(page, batch.locator(".lib-batch-skip"));
      await batch.waitFor({ state: "detached" });
      await page.waitForFunction(
        () => {
          const s = document.querySelector("#status")?.textContent || "";
          return s.includes("Kept 1 changed locally") && s.includes("1 up to date");
        },
      );
      assert.deepEqual(dialogs, []);
      assert.deepEqual(errors, []);
    });

    // C: Hierarchy (A→Z main list), search across all fields, auto-expand,
    // tri-state checkboxes, collapsed group/sub-part visibility semantics,
    // Select all / Invert / Clear, Enter no-submit, double Esc, backdrop close.
    await t.test("hierarchy, search, tri-state, collapsed visibility, Enter/Esc/backdrop", async () => {
      const posts = [];
      let r1Call = 0;
      const state = {
        skillGroups: [{ name: "My Pack", skills: ["pack-one", "pack-two"] }],
        skills: [
          ghSkill("pack-one", "custom/repo-x", "skills", {
            edited: true,
            note: "custom-note-needle",
            check: { status: "update" },
          }),
          ghSkill("pack-two", "custom/repo-y", "skills", {
            edited: true,
            bundle: "bundle-needle",
            check: { status: "current" },
          }),
          ghSkill("solo-a", "solo/tools", "skills", {
            edited: true,
            description: "desc-needle",
            check: { status: "update" },
          }),
          ...Array.from({ length: 5 }, (_, i) =>
            ghSkill(`r1-${i}`, "org/repo1", "skills", { edited: true, check: { status: "update" } }),
          ),
          ...Array.from({ length: 4 }, (_, i) =>
            ghSkill(`r2-${i}`, "org/repo2", "skills", { edited: true, check: { status: "update" } }),
          ),
          ghSkill("clean-b1", "clean/repo", "skills", { check: { status: "current" } }),
          ghSkill("clean-b2", "clean/repo", "skills", { check: { status: "current" } }),
        ],
      };
      const editedNames = state.skills.filter((s) => s.edited).map((s) => s.name);
      const total = editedNames.length; // 12
      const { ctx, page, errors, dialogs } = await openSkillsPage(browser, {
        lang: "en",
        width: 860,
        sort: "az",
        serverOpts: {
          state,
          posts,
          onSkillPost: ({ what }) => {
            if (what === "update-all") {
              r1Call++;
              return {
                result: {
                  updated: r1Call === 1 ? ["clean-b1"] : ["clean-b1", "clean-b2"],
                  edited: editedNames,
                  unupdated: [
                    ...editedNames.map((n) => ({ what: `skill:${n}`, error: "locally changed" })),
                    ...(r1Call === 1 ? [{ what: "skill:clean-b2", error: "transient fetch error" }] : []),
                  ],
                },
              };
            }
            return { result: {} };
          },
        },
      });
      t.after(() => ctx.close());

      const openUpdateAll = async () => {
        await press(page, page.locator("#view-library .row-head button.lib-barmore"));
        await page.locator(".row-menu .rm-item.lib-updallnow").click();
      };
      await openUpdateAll();
      const batch = page.locator("#modal .lib-update-batch");
      await batch.waitFor();
      assert.deepEqual(posts[0], { what: "update-all", body: {} });

      const groupHead = (label) => batch.locator(".lib-batch-grouphead", { has: page.locator(".name", { hasText: new RegExp(`^${label}$`) }) });
      const subHead = (label) => batch.locator(".lib-batch-subhead", { has: page.locator(".name", { hasText: new RegExp(`^${label}$`) }) });
      const rowOf = (name) => batch.locator("label.lib-batch-row", { has: page.locator(".name", { hasText: new RegExp(`^${name}$`) }) });
      const search = batch.locator(".lib-batch-search");
      const count = batch.locator(".lib-batch-count");
      const btnAll = batch.locator(".lib-batch-all");
      const btnInvert = batch.locator(".lib-batch-invert");
      const btnClear = batch.locator(".lib-batch-clear");
      const btnApply = batch.locator(".lib-batch-apply");

      // Hierarchy order despite main-list A→Z sort
      assert.deepEqual(await batch.locator(".lib-batch-grouphead .name").allTextContents(), ["My Pack", "org", "solo/tools"]);
      assert.deepEqual(await batch.locator(".lib-batch-subhead .name").allTextContents(), ["org/repo1", "org/repo2"]);
      assert.equal(await rowOf("pack-one").locator(".lib-batch-repo").textContent(), "custom/repo-x");
      assert.equal(await rowOf("solo-a").locator(".lib-batch-repo").count(), 0);
      assert.equal(await rowOf("r1-0").locator(".lib-batch-repo").count(), 0);

      // Default unchecked state
      assert.equal((await count.textContent()).trim(), `Selected 0 / ${total}`);
      assert.equal(await btnApply.isDisabled(), true);
      assert.equal((await btnApply.textContent()).trim(), "Apply");
      assert.equal(await btnClear.isDisabled(), true);
      await assertHeadTri(groupHead("My Pack"), { checked: false, indeterminate: false, disabled: false });
      await assertHeadTri(groupHead("org"), { checked: false, indeterminate: false, disabled: false });

      // Tri-state updates on row clicks
      await rowOf("pack-one").locator(".lib-batch-cb").check();
      await assertHeadTri(groupHead("My Pack"), { checked: false, indeterminate: true, disabled: false });
      assert.equal((await btnApply.textContent()).trim(), "Apply (1)");
      await rowOf("pack-two").locator(".lib-batch-cb").check();
      await assertHeadTri(groupHead("My Pack"), { checked: true, indeterminate: false, disabled: false });
      await rowOf("pack-two").locator(".lib-batch-cb").uncheck();
      await assertHeadTri(groupHead("My Pack"), { checked: false, indeterminate: true, disabled: false });

      // Collapse group "My Pack" (1 checked, 1 unchecked inside)
      await groupHead("My Pack").locator(".lib-batch-fold").click();
      assert.equal(await groupHead("My Pack").locator(".lib-batch-fold").getAttribute("aria-expanded"), "false");
      await assertHeadTri(groupHead("My Pack"), { checked: false, indeterminate: false, disabled: true });
      assert.equal((await count.textContent()).trim(), `Selected 1 / ${total}`);

      // Check r1-0 inside org/repo1, then collapse sub-part org/repo1
      await rowOf("r1-0").locator(".lib-batch-cb").check();
      await assertHeadTri(subHead("org/repo1"), { checked: false, indeterminate: true, disabled: false });
      await assertHeadTri(groupHead("org"), { checked: false, indeterminate: true, disabled: false });
      await subHead("org/repo1").locator(".lib-batch-fold").click();
      assert.equal(await subHead("org/repo1").locator(".lib-batch-fold").getAttribute("aria-expanded"), "false");
      await assertHeadTri(subHead("org/repo1"), { checked: false, indeterminate: false, disabled: true });
      // Parent org reflects only expanded visible org/repo2 (0 of 4 checked)
      await assertHeadTri(groupHead("org"), { checked: false, indeterminate: false, disabled: false });
      assert.equal((await count.textContent()).trim(), `Selected 2 / ${total}`);

      // Clicking parent org checkbox checks ONLY visible org/repo2 (4 items), NOT collapsed org/repo1
      await groupHead("org").locator(".lib-batch-cb").click();
      await assertHeadTri(groupHead("org"), { checked: true, indeterminate: false, disabled: false });
      await assertHeadTri(subHead("org/repo2"), { checked: true, indeterminate: false, disabled: false });
      await assertHeadTri(subHead("org/repo1"), { checked: false, indeterminate: false, disabled: true });
      assert.equal((await count.textContent()).trim(), `Selected 6 / ${total}`);

      // Toolbar Select all checks only remaining visible solo-a (not collapsed My Pack / org/repo1)
      await btnAll.click();
      assert.equal((await count.textContent()).trim(), `Selected 7 / ${total}`);
      assert.equal(await btnAll.isDisabled(), true);

      // Toolbar Invert selection flips only visible rows (solo-a + 4 in org/repo2); hidden pack-one & r1-0 stay checked
      await btnInvert.click();
      assert.equal((await count.textContent()).trim(), `Selected 2 / ${total}`);
      await assertRowState(rowOf("solo-a"), { checked: false, disabled: false });
      await assertHeadTri(groupHead("org"), { checked: false, indeterminate: false, disabled: false });

      // Re-expand restores exact row checkboxes & tri-state header state
      await groupHead("My Pack").locator(".lib-batch-fold").click();
      await assertHeadTri(groupHead("My Pack"), { checked: false, indeterminate: true, disabled: false });
      await assertRowState(rowOf("pack-one"), { checked: true, disabled: false });
      await assertRowState(rowOf("pack-two"), { checked: false, disabled: false });

      await subHead("org/repo1").locator(".lib-batch-fold").click();
      await assertHeadTri(subHead("org/repo1"), { checked: false, indeterminate: true, disabled: false });
      await assertHeadTri(groupHead("org"), { checked: false, indeterminate: true, disabled: false });
      await assertRowState(rowOf("r1-0"), { checked: true, disabled: false });
      await assertRowState(rowOf("r1-1"), { checked: false, disabled: false });

      // Search matches name, repo, note, description, bundle, custom group name
      for (const [q, expectedRows] of [
        ["solo-a", ["solo-a"]],
        ["repo-x", ["pack-one"]],
        ["custom-note-needle", ["pack-one"]],
        ["desc-needle", ["solo-a"]],
        ["bundle-needle", ["pack-two"]],
        ["my pack", ["pack-one", "pack-two"]],
      ]) {
        await search.fill(q);
        assert.deepEqual(await batch.locator("label.lib-batch-row .name").allTextContents(), expectedRows, `search "${q}"`);
        assert.equal((await count.textContent()).trim(), `Matched ${expectedRows.length} / ${total} · Selected 2`);
      }

      // Auto-expand collapsed group and sub-part on search
      await search.fill("");
      await groupHead("My Pack").locator(".lib-batch-fold").click();
      await subHead("org/repo1").locator(".lib-batch-fold").click();
      await groupHead("org").locator(".lib-batch-fold").click();
      await search.fill("custom-note-needle");
      assert.equal(await groupHead("My Pack").locator(".lib-batch-fold").getAttribute("aria-expanded"), "true");
      await assertRowState(rowOf("pack-one"), { checked: true, disabled: false });

      await search.fill("r1-2");
      assert.equal(await groupHead("org").locator(".lib-batch-fold").getAttribute("aria-expanded"), "true");
      assert.equal(await subHead("org/repo1").locator(".lib-batch-fold").getAttribute("aria-expanded"), "true");
      assert.deepEqual(await batch.locator("label.lib-batch-row .name").allTextContents(), ["r1-2"]);

      // Enter inside search does not submit
      await search.press("Enter");
      assert.equal(posts.length, 1, "Enter in search must not submit");
      assert.equal(await batch.isVisible(), true);

      // Select all / Invert while filtered affect only visible rows; hidden stay untouched
      await btnAll.click(); // checks r1-2 -> selected 3 (pack-one, r1-0, r1-2)
      assert.equal((await count.textContent()).trim(), `Matched 1 / ${total} · Selected 3`);
      await btnInvert.click(); // unchecks r1-2 -> selected 2 (pack-one, r1-0)
      assert.equal((await count.textContent()).trim(), `Matched 1 / ${total} · Selected 2`);

      // Collapse matched group & sub-part while a multi-group search is active:
      // - rendered rows and selection controls follow expanded visible rows only;
      // - Matched {matchedCount} / {total} and header gcount badges keep search-matched counts.
      await search.fill("skill"); // matches My Pack (2) + org/repo1 (5) + org/repo2 (4) = 11 (excludes solo-a)
      assert.equal(await batch.locator("label.lib-batch-row").count(), 11);
      assert.equal((await count.textContent()).trim(), `Matched 11 / ${total} · Selected 2`);
      assert.equal((await groupHead("My Pack").locator(".lib-batch-gcount").textContent()).trim(), "2 / 2");
      assert.equal((await groupHead("org").locator(".lib-batch-gcount").textContent()).trim(), "9 / 9");
      assert.equal((await subHead("org/repo1").locator(".lib-batch-gcount").textContent()).trim(), "5 / 5");
      assert.equal((await subHead("org/repo2").locator(".lib-batch-gcount").textContent()).trim(), "4 / 4");

      // Collapse matched sub-part org/repo1 (contains checked r1-0)
      await subHead("org/repo1").locator(".lib-batch-fold").click();
      assert.equal(await subHead("org/repo1").locator(".lib-batch-fold").getAttribute("aria-expanded"), "false");
      assert.equal(await batch.locator("label.lib-batch-row").count(), 6);
      await assertHeadTri(subHead("org/repo1"), { checked: false, indeterminate: false, disabled: true });
      await assertHeadTri(groupHead("org"), { checked: false, indeterminate: false, disabled: false });
      assert.equal((await subHead("org/repo1").locator(".lib-batch-gcount").textContent()).trim(), "5 / 5");
      assert.equal((await groupHead("org").locator(".lib-batch-gcount").textContent()).trim(), "9 / 9");
      assert.equal((await count.textContent()).trim(), `Matched 11 / ${total} · Selected 2`);

      // Collapse matched group My Pack (contains checked pack-one)
      await groupHead("My Pack").locator(".lib-batch-fold").click();
      assert.equal(await groupHead("My Pack").locator(".lib-batch-fold").getAttribute("aria-expanded"), "false");
      assert.equal(await batch.locator("label.lib-batch-row").count(), 4);
      await assertHeadTri(groupHead("My Pack"), { checked: false, indeterminate: false, disabled: true });
      assert.equal((await groupHead("My Pack").locator(".lib-batch-gcount").textContent()).trim(), "2 / 2");
      assert.equal((await count.textContent()).trim(), `Matched 11 / ${total} · Selected 2`);

      // Select all / Invert while filtered & partially collapsed touch only expanded org/repo2 (4 rows)
      await btnAll.click();
      assert.equal((await count.textContent()).trim(), `Matched 11 / ${total} · Selected 6`);
      assert.equal(await btnAll.isDisabled(), true);
      await assertHeadTri(subHead("org/repo2"), { checked: true, indeterminate: false, disabled: false });
      await assertHeadTri(groupHead("org"), { checked: true, indeterminate: false, disabled: false });
      await assertHeadTri(subHead("org/repo1"), { checked: false, indeterminate: false, disabled: true });
      await assertHeadTri(groupHead("My Pack"), { checked: false, indeterminate: false, disabled: true });

      await btnInvert.click();
      assert.equal((await count.textContent()).trim(), `Matched 11 / ${total} · Selected 2`);
      await assertHeadTri(subHead("org/repo2"), { checked: false, indeterminate: false, disabled: false });
      await assertHeadTri(groupHead("org"), { checked: false, indeterminate: false, disabled: false });

      // Collapse remaining matched group org -> 0 rendered rows, Select all & Invert disabled, matched counts kept
      await groupHead("org").locator(".lib-batch-fold").click();
      assert.equal(await batch.locator("label.lib-batch-row").count(), 0);
      await assertHeadTri(groupHead("org"), { checked: false, indeterminate: false, disabled: true });
      assert.equal(await btnAll.isDisabled(), true);
      assert.equal(await btnInvert.isDisabled(), true);
      assert.equal((await count.textContent()).trim(), `Matched 11 / ${total} · Selected 2`);
      assert.equal((await groupHead("org").locator(".lib-batch-gcount").textContent()).trim(), "9 / 9");
      assert.equal((await groupHead("My Pack").locator(".lib-batch-gcount").textContent()).trim(), "2 / 2");

      // Re-expand restores rendered rows, checked state, and tri-state headers
      await groupHead("My Pack").locator(".lib-batch-fold").click();
      await groupHead("org").locator(".lib-batch-fold").click();
      await subHead("org/repo1").locator(".lib-batch-fold").click();
      assert.equal(await batch.locator("label.lib-batch-row").count(), 11);
      await assertRowState(rowOf("pack-one"), { checked: true, disabled: false });
      await assertRowState(rowOf("pack-two"), { checked: false, disabled: false });
      await assertRowState(rowOf("r1-0"), { checked: true, disabled: false });
      await assertRowState(rowOf("r1-1"), { checked: false, disabled: false });
      await assertHeadTri(groupHead("My Pack"), { checked: false, indeterminate: true, disabled: false });
      await assertHeadTri(subHead("org/repo1"), { checked: false, indeterminate: true, disabled: false });
      await assertHeadTri(groupHead("org"), { checked: false, indeterminate: true, disabled: false });

      // Partial-match search ("r1-2"): badges strictly distinguish visCount from totalCount
      // before and after collapsing, and Clear removes hidden selections (pack-one, r1-0).
      await search.fill("r1-2");
      assert.equal(await batch.locator("label.lib-batch-row").count(), 1);
      assert.equal(await rowOf("pack-one").count(), 0);
      assert.equal(await rowOf("r1-0").count(), 0);
      assert.equal((await count.textContent()).trim(), `Matched 1 / ${total} · Selected 2`);
      assert.equal((await groupHead("org").locator(".lib-batch-gcount").textContent()).trim(), "1 / 9");
      assert.equal((await subHead("org/repo1").locator(".lib-batch-gcount").textContent()).trim(), "1 / 5");

      // Collapse matched sub-part org/repo1 under partial-match search "r1-2"
      await subHead("org/repo1").locator(".lib-batch-fold").click();
      assert.equal(await subHead("org/repo1").locator(".lib-batch-fold").getAttribute("aria-expanded"), "false");
      assert.equal(await batch.locator("label.lib-batch-row").count(), 0);
      await assertHeadTri(subHead("org/repo1"), { checked: false, indeterminate: false, disabled: true });
      await assertHeadTri(groupHead("org"), { checked: false, indeterminate: false, disabled: true });
      assert.equal(await btnAll.isDisabled(), true);
      assert.equal(await btnInvert.isDisabled(), true);
      assert.equal((await count.textContent()).trim(), `Matched 1 / ${total} · Selected 2`);
      assert.equal((await groupHead("org").locator(".lib-batch-gcount").textContent()).trim(), "1 / 9");
      assert.equal((await subHead("org/repo1").locator(".lib-batch-gcount").textContent()).trim(), "1 / 5");

      // Collapse matched group org under partial-match search "r1-2"
      await groupHead("org").locator(".lib-batch-fold").click();
      assert.equal(await groupHead("org").locator(".lib-batch-fold").getAttribute("aria-expanded"), "false");
      assert.equal(await batch.locator("label.lib-batch-row").count(), 0);
      await assertHeadTri(groupHead("org"), { checked: false, indeterminate: false, disabled: true });
      assert.equal(await btnAll.isDisabled(), true);
      assert.equal(await btnInvert.isDisabled(), true);
      assert.equal((await count.textContent()).trim(), `Matched 1 / ${total} · Selected 2`);
      assert.equal((await groupHead("org").locator(".lib-batch-gcount").textContent()).trim(), "1 / 9");

      // Clear clears EVERYTHING including hidden items (pack-one & r1-0 are not in the DOM)
      assert.equal(await rowOf("pack-one").count(), 0);
      assert.equal(await rowOf("r1-0").count(), 0);
      await btnClear.click();
      assert.equal((await count.textContent()).trim(), `Matched 1 / ${total} · Selected 0`);
      assert.equal(await btnClear.isDisabled(), true);
      assert.equal(await btnApply.isDisabled(), true);
      assert.equal((await groupHead("org").locator(".lib-batch-gcount").textContent()).trim(), "1 / 9");

      // First Esc clears non-empty search without closing modal; re-expanding confirms hidden items were cleared
      await search.focus();
      await page.keyboard.press("Escape");
      assert.equal(await search.inputValue(), "");
      assert.equal(await batch.isVisible(), true, "first Esc clears search only");
      assert.equal((await count.textContent()).trim(), `Selected 0 / ${total}`);
      await groupHead("org").locator(".lib-batch-fold").click();
      await subHead("org/repo1").locator(".lib-batch-fold").click();
      assert.equal(await batch.locator("label.lib-batch-row").count(), total);
      await assertRowState(rowOf("pack-one"), { checked: false, disabled: false });
      await assertRowState(rowOf("r1-0"), { checked: false, disabled: false });
      assert.equal(await batch.locator("label.lib-batch-row .lib-batch-cb:checked").count(), 0);

      await page.keyboard.press("Escape");
      await batch.waitFor({ state: "detached" });
      await page.locator("#modal").waitFor({ state: "hidden" });
      assert.equal(await page.locator("#modal").isHidden(), true, "second Esc hides #modal without discard dialog");
      assert.equal(posts.length, 1, "second Esc closes without submitting");
      await page.waitForFunction(
        (n) => {
          const s = document.querySelector("#status")?.textContent || "";
          return s.includes(`Kept ${n} changed locally`)
            && s.includes("1 up to date")
            && s.includes("clean-b2 wasn't updated: transient fetch error");
        },
        total,
      );
      assert(!(await page.locator("#status").textContent()).includes("2 up to date"));

      // Backdrop click closes cleanly without discard dialog and prints THIS Round 1 summary
      await openUpdateAll();
      await batch.waitFor();
      assert.equal(posts.length, 2);
      assert.deepEqual(posts[1], { what: "update-all", body: {} });
      assert((await batch.locator(".lib-confirm").textContent()).includes("2 up to date"));
      await rowOf("solo-a").locator(".lib-batch-cb").check();
      await backdropClick(page);
      await batch.waitFor({ state: "detached" });
      await page.locator("#modal").waitFor({ state: "hidden" });
      assert.equal(await page.locator("#modal").isHidden(), true, "backdrop click hides #modal without discard dialog");
      assert.equal(await page.locator("#modal .dialog > *").count(), 0, "no in-app dialog left open");
      assert.equal(posts.length, 2, "backdrop click closes without submitting");
      await page.waitForFunction(
        (n) => {
          const s = document.querySelector("#status")?.textContent || "";
          return s.includes(`Kept ${n} changed locally`) && s.includes("2 up to date");
        },
        total,
      );
      assert(!(await page.locator("#status").textContent()).includes("transient fetch error"));
      assert.match((await page.locator("#status").getAttribute("class")) || "", /\bwarn\b/);
      assert.deepEqual(dialogs, []);
      assert.deepEqual(errors, []);
    });

    // D: Round 2 Apply — in-flight locking, success combined summary & list refresh,
    // partial failure (gone + unupdated + warned), rejected request retry.
    await t.test("Round 2 Apply: in-flight lock, success refresh, partial failure, and rejected retry", async () => {
      const posts = [];
      let round2Gate = null;
      let mode = "success";
      const baseSkills = () => [
        ghSkill("plain-1", "acme/batch", "skills", { check: { status: "update", commit: "c2" } }),
        ghSkill("cf-1", "acme/batch", "skills", { edited: true, check: { status: "update", commit: "c2" } }),
        ghSkill("cf-keep", "acme/batch", "skills", { edited: true, check: { status: "update", commit: "c2" } }),
      ];
      const state = { skills: baseSkills() };
      const { ctx, page, errors, dialogs } = await openSkillsPage(browser, {
        lang: "en",
        width: 860,
        serverOpts: {
          state,
          posts,
          onSkillPost: async ({ what, body }) => {
            if (what === "update-some" && !body.replace) {
              const plain = state.skills.find((s) => s.name === "plain-1");
              if (plain) plain.check = { status: "current", commit: "c2" };
              const edited = state.skills.filter((s) => s.edited).map((s) => s.name);
              return {
                result: {
                  updated: ["plain-1"],
                  edited,
                  unupdated: edited.map((n) => ({ what: `skill:${n}`, error: "locally changed" })),
                  changed: ["claude"],
                },
              };
            }
            if (what === "update-some" && body.replace) {
              if (round2Gate) await round2Gate.promise;
              if (mode === "reject") return { status: 500, error: "disk full" };
              const reqNames = new Set(Array.isArray(body.names) ? body.names : []);
              if (mode === "partial") {
                const pick = (n) => reqNames.has(n);
                return {
                  result: {
                    updated: ["cf-ok"].filter(pick),
                    backedUp: ["cf-ok"].filter(pick),
                    gone: ["cf-gone"].filter(pick),
                    unupdated: pick("cf-fail") ? [{ what: "skill:cf-fail", error: "network boom" }] : [],
                    warned: pick("cf-warn") ? [held("cf-warn", "w1")] : [],
                    changed: ["claude"],
                  },
                };
              }
              const updated = [];
              for (const s of state.skills) {
                if (reqNames.has(s.name)) {
                  s.edited = false;
                  s.check = { status: "current", commit: "c2" };
                  updated.push(s.name);
                }
              }
              return { result: { updated, backedUp: updated, changed: ["claude"] } };
            }
            return { result: {} };
          },
        },
      });
      t.after(() => ctx.close());

      const batch = page.locator("#modal .lib-update-batch");
      const rowOf = (name) => batch.locator("label.lib-batch-row", { has: page.locator(".name", { hasText: new RegExp(`^${name}$`) }) });

      // 1) In-flight lock + reject retry + success refresh
      await press(page, page.locator("#view-library .row-head button.lib-updall", { hasText: "Update 3" }));
      await batch.waitFor();
      await rowOf("cf-1").locator(".lib-batch-cb").check();

      mode = "reject";
      round2Gate = defer();
      await press(page, batch.locator(".lib-batch-apply"));
      await page.waitForFunction(() => document.querySelector("#modal .lib-update-batch")?.getAttribute("aria-busy") === "true");

      // All controls disabled while submitting; Esc and backdrop blocked
      assert.equal(await batch.locator(".lib-batch-apply").getAttribute("aria-busy"), "true");
      assert.equal(await batch.locator(".lib-batch-apply").isDisabled(), true);
      assert.equal(await batch.locator(".lib-batch-skip").isDisabled(), true);
      assert.equal(await batch.locator(".lib-batch-search").isDisabled(), true);
      assert.equal(await batch.locator(".lib-batch-all").isDisabled(), true);
      assert.equal(await batch.locator(".lib-batch-invert").isDisabled(), true);
      assert.equal(await batch.locator(".lib-batch-clear").isDisabled(), true);
      assert.equal(await batch.locator(".lib-batch-fold").first().isDisabled(), true);
      assert.equal(await batch.locator(".lib-batch-grouphead .lib-batch-cb").first().isDisabled(), true);
      assert.equal(await rowOf("cf-1").locator(".lib-batch-cb").isDisabled(), true);

      await page.keyboard.press("Escape");
      await backdropClick(page);
      assert.equal(await batch.isVisible(), true, "Esc and backdrop blocked while Round 2 in flight");

      // Reject first Round 2 attempt -> modal stays open with checked state & inline error
      round2Gate.resolve();
      round2Gate = null;
      await page.waitForFunction(() => document.querySelector("#modal .lib-update-batch .lib-batch-err")?.textContent.includes("disk full"));
      assert.equal(await batch.isVisible(), true);
      assert.equal(await batch.getAttribute("aria-busy"), null);
      assert.equal(await batch.locator(".lib-batch-apply").isDisabled(), false);
      assert.equal(await rowOf("cf-1").locator(".lib-batch-cb").isChecked(), true, "checked state kept after error");

      // Retry succeeds -> modal closes, list refreshes, combined summary shown
      mode = "success";
      await press(page, batch.locator(".lib-batch-apply"));
      await batch.waitFor({ state: "detached" });
      assert.deepEqual(posts[1], { what: "update-some", body: { names: ["cf-1"], replace: true } });
      assert.deepEqual(posts[2], { what: "update-some", body: { names: ["cf-1"], replace: true } });
      await page.waitForFunction(
        () => document.querySelector("#status")?.textContent.includes("1 replaced from upstream (backup kept)"),
      );
      const okSummary = (await page.locator("#status").textContent()).trim();
      assert(okSummary.includes("Kept 1 changed locally"), okSummary);
      assert(okSummary.includes("1 up to date"), okSummary);
      assert.match((await page.locator("#status").getAttribute("class")) || "", /\bwarn\b/);
      // Main list refreshed: cf-1 row is still present & visible and no longer carries Changed here tag
      const cf1Row = page.locator("#view-library .lib-skill", { has: page.locator(".name > .nm", { hasText: /^cf-1$/ }) });
      await cf1Row.waitFor({ state: "visible" });
      assert.equal(await cf1Row.count(), 1, "cf-1 row must still exist after refresh");
      assert.equal(await cf1Row.isVisible(), true, "cf-1 row must remain visible after refresh");
      assert.equal(await cf1Row.locator(".lib-tag.lib-edited").count(), 0, "cf-1 no longer carries Changed here");
      const cfKeepRow = page.locator("#view-library .lib-skill", { has: page.locator(".name > .nm", { hasText: /^cf-keep$/ }) });
      await cfKeepRow.waitFor({ state: "visible" });
      assert.equal(await cfKeepRow.locator(".lib-tag.lib-edited").count(), 1, "unchecked cf-keep still carries Changed here");

      // 2) Partial failure: gone + unupdated + warned + kept + up to date + replaced
      state.skills = [
        ghSkill("plain-1", "acme/batch", "skills", { check: { status: "update", commit: "c2" } }),
        ghSkill("cf-ok", "acme/batch", "skills", { edited: true, check: { status: "update", commit: "c2" } }),
        ghSkill("cf-gone", "acme/batch", "skills", { edited: true, check: { status: "update", commit: "c2" } }),
        ghSkill("cf-fail", "acme/batch", "skills", { edited: true, check: { status: "update", commit: "c2" } }),
        ghSkill("cf-warn", "acme/batch", "skills", { edited: true, check: { status: "update", commit: "c2" } }),
        ghSkill("cf-keep", "acme/batch", "skills", { edited: true, check: { status: "update", commit: "c2" } }),
      ];
      mode = "partial";
      await page.goto("http://magpie.test/?view=library");
      await page.locator("#view-library .row-head button.lib-updall", { hasText: "Update 6" }).waitFor();
      await press(page, page.locator("#view-library .row-head button.lib-updall", { hasText: "Update 6" }));
      await batch.waitFor();
      for (const n of ["cf-ok", "cf-gone", "cf-fail", "cf-warn"]) {
        await rowOf(n).locator(".lib-batch-cb").check();
      }
      await press(page, batch.locator(".lib-batch-apply"));
      await batch.waitFor({ state: "detached" });

      assert.equal(posts.length, 5);
      assert.equal(posts[3].what, "update-some");
      assert.equal(posts[3].body.replace, undefined);
      assert.equal(posts[4].what, "update-some");
      assert.equal(posts[4].body.replace, true);
      assert.deepEqual([...posts[4].body.names].sort(), ["cf-fail", "cf-gone", "cf-ok", "cf-warn"]);
      assert.equal(posts[4].body.names.includes("cf-keep"), false, "unchecked cf-keep must be excluded");
      assert.equal(posts[4].body.names.includes("plain-1"), false, "already-updated plain-1 must be excluded");

      await page.waitForFunction(
        () => document.querySelector("#status")?.textContent.includes("network boom"),
      );
      const partialText = (await page.locator("#status").textContent()).trim();
      assert(partialText.includes("cf-gone was removed from its source"), partialText);
      assert(partialText.includes("cf-fail wasn't updated: network boom"), partialText);
      assert(partialText.includes("Not updated, the update has new warnings: cf-warn. Update each from its row to see them."), partialText);
      assert(partialText.includes("Kept 1 changed locally"), partialText);
      assert(partialText.includes("1 up to date"), partialText);
      assert(partialText.includes("1 replaced from upstream (backup kept)"), partialText);
      assert.match((await page.locator("#status").getAttribute("class")) || "", /\bwarn\b/);
      assert.deepEqual(dialogs, []);
      assert.deepEqual(errors, []);
    });

    // E1: Held warnings in Round 1 lead render BOTH when skillCheck is lazy-loaded
    // AND when window.skillCheck is already pre-loaded.
    await t.test("Round 1 held warnings render when skillCheck is lazy-loaded and when pre-loaded", async () => {
      const posts = [];
      const checkGate = defer();
      const state = {
        skills: [
          ghSkill("ed-a", "acme/warn", "skills", { edited: true, check: { status: "update", commit: "c2" } }),
          ghSkill("w-1", "acme/warn", "skills", { check: { status: "update", commit: "c2" } }),
        ],
      };
      const { ctx, page, errors, dialogs } = await openSkillsPage(browser, {
        lang: "en",
        width: 860,
        serverOpts: {
          state,
          posts,
          onSkillCheckJs: async (route, raw) => {
            await checkGate.promise;
            await route.fulfill({ contentType: "text/javascript", body: raw });
          },
          onSkillPost: () => ({
            result: {
              edited: ["ed-a"],
              unupdated: [{ what: "skill:ed-a", error: "locally changed" }],
              warned: [held("w-1", "s1")],
            },
          }),
        },
      });
      t.after(() => ctx.close());

      const warnNeedle = "Not updated, the update has new warnings: w-1. Update each from its row to see them.";
      const batch = page.locator("#modal .lib-update-batch");

      // Lazy-loaded case: modal opens while skillcheck.js is still pending
      assert.equal(await page.evaluate(() => !!window.skillCheck), false);
      await press(page, page.locator("#view-library .row-head button.lib-updall", { hasText: "Update 2" }));
      await batch.waitFor();
      checkGate.resolve();
      await page.waitForFunction(
        (needle) => document.querySelector("#modal .lib-update-batch .lib-confirm")?.textContent.includes(needle),
        warnNeedle,
      );
      await press(page, batch.locator(".lib-batch-skip"));
      await batch.waitFor({ state: "detached" });

      // Pre-loaded case: window.skillCheck is already loaded before opening modal
      assert.equal(await page.evaluate(() => !!window.skillCheck), true);
      await press(page, page.locator("#view-library .row-head button.lib-updall", { hasText: "Update 2" }));
      await batch.waitFor();
      assert(
        (await batch.locator(".lib-confirm").textContent()).includes(warnNeedle),
        "pre-loaded skillCheck must immediately append Round 1 held warnings to modal lead",
      );
      await press(page, batch.locator(".lib-batch-skip"));
      await batch.waitFor({ state: "detached" });
      assert.deepEqual(dialogs, []);
      assert.deepEqual(errors, []);
    });

    // E2: Shared Round 1 in-flight mutex across all entry points + no overwrite of open modal
    await t.test("shared Round 1 mutex blocks concurrent requests and preserves an open modal", async () => {
      const posts = [];
      let r1Gate = defer();
      const state = {
        skills: [
          ghSkill("s1-a", "g1/one", "skills", { edited: true, check: { status: "update" } }),
          ghSkill("s1-b", "g1/one", "skills", { check: { status: "update" } }),
          ghSkill("s2-a", "g2/two", "skills", { check: { status: "update" } }),
        ],
      };
      const { ctx, page, errors, dialogs } = await openSkillsPage(browser, {
        lang: "en",
        width: 860,
        trackFetch: true,
        serverOpts: {
          state,
          posts,
          onSkillPost: async () => {
            await r1Gate.promise;
            return {
              result: {
                updated: ["s1-b"],
                edited: ["s1-a"],
                unupdated: [{ what: "skill:s1-a", error: "locally changed" }],
              },
            };
          },
        },
      });
      t.after(() => ctx.close());

      const BAR_UPD_SEL = "#view-library .lib-skillshead button.action.lib-updall:not(.lib-select):not(.lib-barmore):not(.lib-cleanup)";
      const barBtn = page.locator(BAR_UPD_SEL);
      const g1Btn = page.locator("#view-library .lib-group[data-group='gh:g1/one'] .lib-grouphead button.action.lib-updall");
      const g2Btn = page.locator("#view-library .lib-group[data-group='gh:g2/two'] .lib-grouphead button.action.lib-updall");

      await press(page, g1Btn);
      await page.waitForFunction((sel) => document.querySelector(sel)?.disabled === true, BAR_UPD_SEL);
      assert.equal((await barBtn.textContent()).trim(), "Updating…");
      assert.match((await barBtn.getAttribute("class")) || "", /\bbusy\b/);
      assert.equal(await g2Btn.isDisabled(), true);
      assert.equal((await g2Btn.textContent()).trim(), "Updating…");
      assert.match((await g2Btn.getAttribute("class")) || "", /\bbusy\b/);

      // Attempt forced clicks / synthetic DOM clicks on other update buttons while Round 1 is in flight
      // and verify synchronously in the browser that no additional fetch was initiated
      const clickCounts = await page.evaluate((sel) => {
        const before = window.__batchUpdateFetches.length;
        for (const b of document.querySelectorAll(`${sel}, #view-library .lib-grouphead button.action.lib-updall`)) {
          b.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        }
        return { before, after: window.__batchUpdateFetches.length };
      }, BAR_UPD_SEL);
      assert.deepEqual(clickCounts, { before: 1, after: 1 }, "concurrent Round 1 click must not initiate a second fetch");

      // Open another modal while Round 1 is still in flight; Round 1 completing must not overwrite it
      const s1aRow = page.locator("#view-library .lib-skill", { has: page.locator(".name", { hasText: /^s1-a/ }) });
      await s1aRow.locator(".lib-rowacts button.lib-icon").first().click();
      const otherModal = page.locator("#modal .lib-update-edited");
      await otherModal.waitFor();

      r1Gate.resolve();
      await page.waitForFunction(
        () => document.querySelector("#status")?.textContent.includes("Kept 1 changed locally"),
      );
      assert.equal(await page.evaluate(() => window.__batchUpdateFetches.length), 1, "browser fetch count stays 1 after Round 1 settles");
      assert.equal(posts.length, 1, "route post count stays 1 after Round 1 settles");
      assert.equal(await otherModal.isVisible(), true, "Round 1 must not overwrite an already open modal");
      assert.equal(await page.locator("#modal .lib-update-batch").count(), 0);
      await press(page, otherModal.locator(".bar button", { hasText: "Keep mine" }));
      await otherModal.waitFor({ state: "detached" });

      // Also verify ⋯ menu Update all shares the busy guard when no plain updates exist
      const posts2 = [];
      const r1Gate2 = defer();
      const state2 = {
        skills: [
          ghSkill("u-1", "g1/one", "skills", { check: { status: "current" } }),
          ghSkill("u-2", "g1/one", "skills", { check: { status: "current" } }),
        ],
      };
      const p2 = await openSkillsPage(browser, {
        lang: "en",
        width: 860,
        trackFetch: true,
        serverOpts: {
          state: state2,
          posts: posts2,
          onSkillPost: async () => {
            await r1Gate2.promise;
            return { result: { updated: ["u-1", "u-2"] } };
          },
        },
      });
      t.after(() => p2.ctx.close());

      await press(p2.page, p2.page.locator("#view-library .row-head button.lib-barmore"));
      await p2.page.locator(".row-menu .rm-item.lib-updallnow").click();
      const busyBar = p2.page.locator("#view-library .row-head button.lib-updall.lib-updallnow");
      await busyBar.waitFor();
      assert.equal(await busyBar.isDisabled(), true);
      assert.equal((await busyBar.textContent()).trim(), "Updating…");
      const clickCounts2 = await p2.page.evaluate(() => {
        const before = window.__batchUpdateFetches.length;
        document.querySelector("#view-library .row-head button.lib-updall.lib-updallnow")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        return { before, after: window.__batchUpdateFetches.length };
      });
      assert.deepEqual(clickCounts2, { before: 1, after: 1 }, "concurrent Update all click must not initiate a second fetch");
      r1Gate2.resolve();
      await p2.page.waitForFunction(() => document.querySelector("#status")?.textContent.includes("2 skills up to date"));
      assert.equal(await p2.page.evaluate(() => window.__batchUpdateFetches.length), 1, "browser fetch count stays 1 after Update all settles");
      assert.equal(posts2.length, 1, "route post count stays 1 after Update all settles");
      assert.deepEqual(dialogs, []);
      assert.deepEqual(errors, []);
      assert.deepEqual(p2.dialogs, []);
      assert.deepEqual(p2.errors, []);
    });

    // E3: loadCheck() failure (500) fallback warning message in #status with .warn class
    await t.test("loadCheck failure falls back to warning message with .warn class", async () => {
      const posts = [];
      const state = {
        skills: [
          ghSkill("cf-warn", "acme/fail", "skills", { edited: true, check: { status: "update", commit: "c2" } }),
        ],
      };
      const { ctx, page, errors, dialogs } = await openSkillsPage(browser, {
        lang: "en",
        width: 860,
        serverOpts: {
          state,
          posts,
          onSkillCheckJs: async (route) => {
            await route.fulfill({ status: 500, body: "boom" });
          },
          onSkillPost: ({ body }) => {
            if (!body.replace) {
              return {
                result: {
                  edited: ["cf-warn"],
                  unupdated: [{ what: "skill:cf-warn", error: "locally changed" }],
                },
              };
            }
            return { result: { warned: [held("cf-warn", "s1")] } };
          },
        },
      });
      t.after(() => ctx.close());

      assert.equal(await page.evaluate(() => !!window.skillCheck), false);
      await press(page, page.locator("#view-library .row-head button.lib-updall", { hasText: "Update 1" }));
      const batch = page.locator("#modal .lib-update-batch");
      await batch.waitFor();
      await batch.locator("label.lib-batch-row .lib-batch-cb").check();
      await press(page, batch.locator(".lib-batch-apply"));
      await batch.waitFor({ state: "detached" });

      await page.waitForFunction(
        () => document.querySelector("#status")?.textContent.includes("Update has new warnings: cf-warn"),
      );
      const cls = (await page.locator("#status").getAttribute("class")) || "";
      const txt = (await page.locator("#status").textContent()).trim();
      assert.match(cls, /\bwarn\b/, `expected .warn status class, got ${cls}`);
      assert.doesNotMatch(cls, /\bok\b/);
      assert(!txt.includes("0 skills up to date"), txt);
      assert.deepEqual(dialogs, []);
      assert.deepEqual(errors, []);
    });

    // Final-review Important #1: omitted res.edited must NOT misclassify a fetch error on an edited skill
    await t.test("Round 1 fetch failure on edited skill without res.edited shows warning, not conflict modal", async () => {
      const posts = [];
      const state = {
        skills: [
          ghSkill("alpha", "acme/timeout", "skills", { edited: true, check: { status: "update", commit: "c2" } }),
        ],
      };
      const { ctx, page, errors, dialogs } = await openSkillsPage(browser, {
        lang: "en",
        width: 860,
        serverOpts: {
          state,
          posts,
          onSkillPost: () => ({
            result: {
              unupdated: [{ what: "skill:alpha", error: "upstream timed out" }],
            },
          }),
        },
      });
      t.after(() => ctx.close());

      await press(page, page.locator("#view-library .row-head button.lib-updall", { hasText: "Update 1" }));
      await page.waitForFunction(
        () => document.querySelector("#status")?.textContent.includes("alpha wasn't updated: upstream timed out"),
      );
      assert.equal(await page.locator("#modal .lib-update-batch").count(), 0, "conflict modal must not open without res.edited");
      assert.match((await page.locator("#status").getAttribute("class")) || "", /\bwarn\b/);
      assert.deepEqual(posts, [{ what: "update-some", body: { names: ["alpha"] } }]);
      assert.deepEqual(dialogs, []);
      assert.deepEqual(errors, []);
    });

    // Final-review Important #2: Update all stays available in ⋯ menu when kept edited skill leaves stale < fresh
    await t.test("Update all remains in ⋯ menu when toolbar Update 1 does not cover every updatable skill", async () => {
      const posts = [];
      const state = {
        skills: [
          ghSkill("alpha", "acme/one", "skills", { edited: true, check: { status: "update", commit: "c2" } }),
          ghSkill("beta", "acme/two", "skills", { edited: true, check: { status: "current", commit: "c1" } }),
        ],
      };
      const { ctx, page, errors, dialogs } = await openSkillsPage(browser, {
        lang: "en",
        width: 860,
        serverOpts: {
          state,
          posts,
          onSkillPost: ({ what, body }) => {
            if (what === "update-some") {
              const edited = body.names.filter((n) => state.skills.some((s) => s.name === n && s.edited));
              return {
                result: {
                  edited,
                  unupdated: edited.map((n) => ({ what: `skill:${n}`, error: "locally changed" })),
                },
              };
            }
            if (what === "update-all") {
              return {
                result: {
                  edited: ["alpha", "beta"],
                  unupdated: [
                    { what: "skill:alpha", error: "locally changed" },
                    { what: "skill:beta", error: "locally changed" },
                  ],
                },
              };
            }
            return { result: {} };
          },
        },
      });
      t.after(() => ctx.close());

      await press(page, page.locator("#view-library .row-head button.lib-updall", { hasText: "Update 1" }));
      const batch = page.locator("#modal .lib-update-batch");
      await batch.waitFor();
      assert.deepEqual(posts[0], { what: "update-some", body: { names: ["alpha"] } });
      await press(page, batch.locator(".lib-batch-skip"));
      await batch.waitFor({ state: "detached" });

      await press(page, page.locator("#view-library .row-head button.lib-barmore"));
      const updAllItem = page.locator(".row-menu .rm-item.lib-updallnow");
      await updAllItem.waitFor();
      await updAllItem.click();
      await batch.waitFor();
      assert.deepEqual(posts[1], { what: "update-all", body: {} });
      assert.deepEqual(
        (await batch.locator("label.lib-batch-row .name").allTextContents()).sort(),
        ["alpha", "beta"],
      );
      await press(page, batch.locator(".lib-batch-skip"));
      await batch.waitFor({ state: "detached" });
      assert.deepEqual(dialogs, []);
      assert.deepEqual(errors, []);
    });

    // Final-review Important #4: Round 2 separates backedUp replacements from plain updates and reports missing skill
    await t.test("Round 2 reports backed-up, plain-updated, and missing skills accurately", async () => {
      const posts = [];
      const state = {
        skills: [
          ghSkill("cf-bak", "acme/r2", "skills", { edited: true, check: { status: "update", commit: "c2" } }),
          ghSkill("cf-plain", "acme/r2", "skills", { edited: true, check: { status: "update", commit: "c2" } }),
          ghSkill("cf-missing", "acme/r2", "skills", { edited: true, check: { status: "update", commit: "c2" } }),
        ],
      };
      const { ctx, page, errors, dialogs } = await openSkillsPage(browser, {
        lang: "en",
        width: 860,
        serverOpts: {
          state,
          posts,
          onSkillPost: ({ body }) => {
            if (!body.replace) {
              return {
                result: {
                  edited: ["cf-bak", "cf-plain", "cf-missing"],
                  unupdated: ["cf-bak", "cf-plain", "cf-missing"].map((n) => ({ what: `skill:${n}`, error: "locally changed" })),
                },
              };
            }
            return {
              result: {
                updated: ["cf-bak", "cf-plain"],
                backedUp: ["cf-bak"],
                unupdated: [{ what: "skill:cf-missing", error: "no skill called cf-missing" }],
                changed: ["claude"],
              },
            };
          },
        },
      });
      t.after(() => ctx.close());

      await press(page, page.locator("#view-library .row-head button.lib-updall", { hasText: "Update 3" }));
      const batch = page.locator("#modal .lib-update-batch");
      await batch.waitFor();
      await batch.locator(".lib-batch-all").click();
      await press(page, batch.locator(".lib-batch-apply"));
      await batch.waitFor({ state: "detached" });

      await page.waitForFunction(
        () => document.querySelector("#status")?.textContent.includes("no skill called cf-missing"),
      );
      const txt = (await page.locator("#status").textContent()).trim();
      assert(txt.includes("1 up to date"), txt);
      assert(txt.includes("1 replaced from upstream (backup kept)"), txt);
      assert(txt.includes("cf-missing wasn't updated: no skill called cf-missing"), txt);
      assert.match((await page.locator("#status").getAttribute("class")) || "", /\bwarn\b/);
      assert.deepEqual(dialogs, []);
      assert.deepEqual(errors, []);
    });

    // Final-review Important #5: two-round summary preserves sync problems alongside counts (partial and all-replaced)
    await t.test("two-round summary preserves filtered agent sync problems alongside counts", async () => {
      const posts = [];
      let round = 0;
      const state = {
        skills: [
          ghSkill("sk-a", "acme/sync", "skills", { edited: true, check: { status: "update", commit: "c2" } }),
          ghSkill("sk-b", "acme/sync", "skills", { edited: true, check: { status: "update", commit: "c2" } }),
        ],
      };
      const { ctx, page, errors, dialogs } = await openSkillsPage(browser, {
        lang: "en",
        width: 860,
        serverOpts: {
          state,
          posts,
          onSkillPost: ({ body }) => {
            round++;
            if (!body.replace) {
              return {
                result: {
                  edited: ["sk-a", "sk-b"],
                  unupdated: [
                    { what: "skill:sk-a", error: "locally changed" },
                    { what: "skill:sk-b", error: "locally changed" },
                  ],
                  problems: round === 1
                    ? [
                        { agent: "claude", what: "skill:sk-a", error: "permission denied" },
                        { agent: "codex", what: "skill:sk-a", error: "unfit", unfit: true },
                      ]
                    : [{ agent: "claude", what: "skill:sk-b", error: "read-only fs" }],
                },
              };
            }
            if (round === 2) {
              return {
                result: {
                  updated: ["sk-a"],
                  backedUp: ["sk-a"],
                  problems: [
                    { agent: "claude", what: "skill:sk-a", error: "permission denied" },
                    { agent: "codex", what: "skill:sk-b", error: "disk full" },
                  ],
                },
              };
            }
            return {
              result: {
                updated: ["sk-a", "sk-b"],
                backedUp: ["sk-a", "sk-b"],
                problems: [],
              },
            };
          },
        },
      });
      t.after(() => ctx.close());

      const rowOf = (name) => page.locator("#modal .lib-update-batch label.lib-batch-row", { has: page.locator(".name", { hasText: new RegExp(`^${name}$`) }) });
      const batch = page.locator("#modal .lib-update-batch");

      // Case 1: partial (1 kept, 1 replaced) + 2 distinct sync problems (duplicate collapsed, unfit filtered)
      await press(page, page.locator("#view-library .row-head button.lib-updall", { hasText: "Update 2" }));
      await batch.waitFor();
      await rowOf("sk-a").locator(".lib-batch-cb").check();
      await press(page, batch.locator(".lib-batch-apply"));
      await batch.waitFor({ state: "detached" });

      await page.waitForFunction(
        () => document.querySelector("#status")?.textContent.includes("permission denied"),
      );
      const t1 = (await page.locator("#status").textContent()).trim();
      assert(t1.includes("Kept 1 changed locally"), t1);
      assert(t1.includes("1 replaced from upstream (backup kept)"), t1);
      assert(t1.includes("Claude Code: permission denied (and 1 more)"), t1);
      assert.match((await page.locator("#status").getAttribute("class")) || "", /\bwarn\b/);

      // Case 2: all replaced (0 kept) + 1 sync problem from Round 1
      await press(page, page.locator("#view-library .row-head button.lib-updall", { hasText: "Update 2" }));
      await batch.waitFor();
      await batch.locator(".lib-batch-all").click();
      await press(page, batch.locator(".lib-batch-apply"));
      await batch.waitFor({ state: "detached" });

      await page.waitForFunction(
        () => document.querySelector("#status")?.textContent.includes("read-only fs"),
      );
      const t2 = (await page.locator("#status").textContent()).trim();
      assert(!t2.includes("Kept "), t2);
      assert(t2.includes("2 replaced from upstream (backup kept)"), t2);
      assert(t2.includes("Claude Code: read-only fs"), t2);
      assert.match((await page.locator("#status").getAttribute("class")) || "", /\bwarn\b/);
      assert.deepEqual(dialogs, []);
      assert.deepEqual(errors, []);
    });

    // Final-review New Minor #1: small multi-repo author group shows repo on each row
    await t.test("small multi-repo author group displays .lib-batch-repo on each row", async () => {
      const posts = [];
      const state = {
        skills: [
          ghSkill("o-a", "smallorg/one", "skills", { edited: true, check: { status: "update", commit: "c2" } }),
          ghSkill("o-b", "smallorg/two", "skills", { edited: true, check: { status: "update", commit: "c2" } }),
        ],
      };
      const { ctx, page, errors, dialogs } = await openSkillsPage(browser, {
        lang: "en",
        width: 860,
        serverOpts: {
          state,
          posts,
          onSkillPost: () => ({
            result: {
              edited: ["o-a", "o-b"],
              unupdated: [
                { what: "skill:o-a", error: "locally changed" },
                { what: "skill:o-b", error: "locally changed" },
              ],
            },
          }),
        },
      });
      t.after(() => ctx.close());

      await press(page, page.locator("#view-library .row-head button.lib-updall", { hasText: "Update 2" }));
      const batch = page.locator("#modal .lib-update-batch");
      await batch.waitFor();
      assert.deepEqual(await batch.locator(".lib-batch-grouphead .name").allTextContents(), ["smallorg"]);
      assert.equal(await batch.locator(".lib-batch-subhead").count(), 0);
      const rowOf = (n) => batch.locator("label.lib-batch-row", { has: page.locator(".name", { hasText: new RegExp(`^${n}$`) }) });
      assert.equal((await rowOf("o-a").locator(".lib-batch-repo").textContent()).trim(), "smallorg/one");
      assert.equal((await rowOf("o-b").locator(".lib-batch-repo").textContent()).trim(), "smallorg/two");
      await press(page, batch.locator(".lib-batch-skip"));
      await batch.waitFor({ state: "detached" });
      assert.deepEqual(dialogs, []);
      assert.deepEqual(errors, []);
    });

    // Final-review New Minor #5: navigating away while Round 1 is in flight suppresses the modal
    await t.test("leaving Skills library view during Round 1 suppresses conflict modal and reports summary", async () => {
      const posts = [];
      let r1Gate = defer();
      const state = {
        skills: [
          ghSkill("a-ed", "acme/nav", "skills", { edited: true, check: { status: "update", commit: "c2" } }),
          ghSkill("a-ok", "acme/nav", "skills", { check: { status: "update", commit: "c2" } }),
        ],
      };
      const { ctx, page, errors, dialogs } = await openSkillsPage(browser, {
        lang: "en",
        width: 860,
        serverOpts: {
          state,
          posts,
          onSkillPost: async () => {
            await r1Gate.promise;
            return {
              result: {
                updated: ["a-ok"],
                edited: ["a-ed"],
                unupdated: [{ what: "skill:a-ed", error: "locally changed" }],
              },
            };
          },
        },
      });
      t.after(() => ctx.close());

      // Case 1: switch to MCP tab inside Library while Round 1 is in flight
      await press(page, page.locator("#view-library .row-head button.lib-updall", { hasText: "Update 2" }));
      await page.locator("#view-library .lib-tabs .opt[data-seg='mcp']").click();
      await page.locator("#view-library .lib-skillshead").waitFor({ state: "detached" });
      r1Gate.resolve();
      await page.waitForFunction(
        () => document.querySelector("#status")?.textContent.includes("Kept 1 changed locally"),
      );
      assert.equal(await page.locator("#modal .lib-update-batch").count(), 0, "modal must not open after switching to MCP tab");

      // Case 2: switch to Skill router part inside Skills tab while Round 1 is in flight
      await page.locator("#view-library .lib-tabs .opt[data-seg='skills']").click();
      await page.locator("#view-library .lib-skillshead").waitFor();
      await page.evaluate(() => { const s = document.querySelector("#status"); if (s) s.textContent = ""; });
      r1Gate = defer();
      await press(page, page.locator("#view-library .row-head button.lib-updall", { hasText: "Update 2" }));
      await page.locator("#view-library .lib-skillparts .opt[data-seg='router']").click();
      await page.locator("#view-library .lib-skillshead").waitFor({ state: "detached" });
      r1Gate.resolve();
      await page.waitForFunction(
        () => document.querySelector("#status")?.textContent.includes("Kept 1 changed locally"),
      );
      assert.equal(await page.locator("#modal .lib-update-batch").count(), 0, "modal must not open after switching to Skill router part");

      // Case 3: switch away from Library view entirely while Round 1 is in flight
      await page.locator("#view-library .lib-skillparts .opt[data-seg='library']").click();
      await page.locator("#view-library .lib-skillshead").waitFor();
      await page.evaluate(() => { const s = document.querySelector("#status"); if (s) s.textContent = ""; });
      r1Gate = defer();
      await press(page, page.locator("#view-library .row-head button.lib-updall", { hasText: "Update 2" }));
      await page.locator('button[data-view="providers"]').click();
      await page.locator("#view-library").waitFor({ state: "hidden" });
      r1Gate.resolve();
      await page.waitForFunction(
        () => document.querySelector("#status")?.textContent.includes("Kept 1 changed locally"),
      );
      assert.equal(await page.locator("#modal .lib-update-batch").count(), 0, "modal must not open after leaving Library view");
      assert.deepEqual(dialogs, []);
      assert.deepEqual(errors, []);
    });
  });
}
