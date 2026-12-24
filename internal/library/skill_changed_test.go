package library

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeSkillTarball serves a repository whose skills/pdf says version.
func fakeSkillTarball(t *testing.T, version *string) {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write(tarball(t, map[string]string{
			"skills/pdf/SKILL.md":  "---\nname: pdf\ndescription: PDFs " + *version + "\n---\n",
			"skills/pdf/forms.md":  "forms " + *version,
			"skills/docx/SKILL.md": "---\nname: docx\ndescription: Word " + *version + "\n---\n",
		}))
	}))
	t.Cleanup(srv.Close)
	old := tarballURL
	tarballURL = func(repo, ref string) string { return srv.URL + "/" + repo + "/" + ref }
	t.Cleanup(func() { tarballURL = old })
}

func skillView(t *testing.T, name string) SkillView {
	t.Helper()
	v, err := Read(nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range v.Skills {
		if s.Name == name {
			return s
		}
	}
	t.Fatalf("no %s on the page", name)
	return SkillView{}
}

// keptBackups is every copy of a skill the backups keep as the library's.
func keptBackups(t *testing.T, name string) []string {
	t.Helper()
	got, _ := filepath.Glob(filepath.Join(BackupDir(), "*", "library", "skills", name, "forms.md"))
	return got
}

// #1449: a skill from GitHub the user changed in the library (by hand, or
// through an agent it is linked into) is said to be changed, and an update
// asks before replacing it: one of it alone is refused unless told to
// replace, an update of every skill leaves it as it is, and once replaced
// the changed version is in the backups. An unchanged one updates as
// before, with no backup of GitHub's old files.
func TestUpdateKeepsASkillChangedHere(t *testing.T) {
	h := sandbox(t)
	version := "one"
	fakeSkillTarball(t, &version)
	ok(t)(InstallSkills("owner/repo", []string{"skills/pdf", "skills/docx"}, []string{"claude"}))
	if s := skillView(t, "pdf"); s.Edited {
		t.Fatal("pdf is said to be changed as installed")
	}
	// Finder showing the folder is no change
	write(t, filepath.Join(skillDir("pdf"), ".DS_Store"), "finder")
	if s := skillView(t, "pdf"); s.Edited {
		t.Fatal("a .DS_Store made pdf changed")
	}

	// edited through Claude Code's link, which is the library's folder
	write(t, filepath.Join(h, ".claude/skills/pdf/forms.md"), "my forms")
	if s := skillView(t, "pdf"); !s.Edited {
		t.Fatal("pdf edited here isn't said to be")
	}
	if s := skillView(t, "docx"); s.Edited {
		t.Fatal("docx is said to be changed")
	}

	version = "two"
	_, err := UpdateSkill("pdf", false)
	var edited *EditedError
	if !errors.As(err, &edited) || edited.Name != "pdf" {
		t.Fatalf("updating the edited pdf: %v", err)
	}
	if s := read(t, filepath.Join(skillDir("pdf"), "forms.md")); s != "my forms" {
		t.Fatalf("the refused update wrote over the edit: %q", s)
	}

	res, err := UpdateSkills()
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(res.Updated, []string{"docx"}) {
		t.Errorf("updated %v, want docx only", res.Updated)
	}
	if len(res.Unupdated) != 1 || res.Unupdated[0].What != "skill:pdf" || !strings.Contains(res.Unupdated[0].Error, "changed here") {
		t.Errorf("unupdated %+v", res.Unupdated)
	}
	if s := read(t, filepath.Join(skillDir("pdf"), "forms.md")); s != "my forms" {
		t.Fatalf("updating every skill wrote over the edit: %q", s)
	}
	if got := keptBackups(t, "docx"); len(got) != 0 {
		t.Errorf("docx, unchanged, was kept with the backups: %v", got)
	}

	ok(t)(UpdateSkill("pdf", true))
	if s := read(t, filepath.Join(skillDir("pdf"), "forms.md")); s != "forms two" {
		t.Fatalf("pdf replaced: %q", s)
	}
	got := keptBackups(t, "pdf")
	if len(got) != 1 || read(t, got[0]) != "my forms" {
		t.Fatalf("the edit replaced isn't in the backups: %v", got)
	}
	if s := skillView(t, "pdf"); s.Edited || s.Description != "PDFs two" {
		t.Fatalf("pdf after the update: %+v", s)
	}
	if !ours(filepath.Join(h, ".claude/skills/pdf"), "pdf") {
		t.Error("claude's link went in the update")
	}
}

// An agent given its skills as copies edits one: until a sync takes the
// edit in, the library's folder is GitHub's, and the copy is what was
// changed. An update asks all the same.
func TestUpdateKeepsACopyEditedInAnAgent(t *testing.T) {
	h := sandbox(t)
	version := "one"
	fakeSkillTarball(t, &version)
	ok(t)(InstallSkills("owner/repo", []string{"skills/pdf"}, []string{"claude"}))
	ok(t)(SetSkillHow("", HowCopy))
	p := filepath.Join(h, ".claude/skills/pdf")
	if linked(p) {
		t.Fatal("claude's pdf is still a link")
	}
	if s := skillView(t, "pdf"); s.Edited {
		t.Fatal("the copy is said to be changed as made")
	}
	later := time.Now().Add(2 * time.Second)
	write(t, filepath.Join(p, "forms.md"), "claude's forms")
	os.Chtimes(filepath.Join(p, "forms.md"), later, later)
	if s := skillView(t, "pdf"); !s.Edited {
		t.Fatal("the copy edited in Claude Code isn't said to be")
	}
	version = "two"
	var edited *EditedError
	if _, err := UpdateSkill("pdf", false); !errors.As(err, &edited) {
		t.Fatalf("updating pdf edited in Claude Code's copy: %v", err)
	}
	if s := read(t, filepath.Join(p, "forms.md")); s != "claude's forms" {
		t.Fatalf("the refused update wrote over the copy: %q", s)
	}
}

// A skill installed before magpie kept the hash of what it fetched can't
// be told changed or not: it isn't said to be, and an update keeps the
// version it replaces, in case it was.
func TestUpdateKeepsWhatItCantTell(t *testing.T) {
	sandbox(t)
	version := "one"
	fakeSkillTarball(t, &version)
	ok(t)(InstallSkills("owner/repo", []string{"skills/pdf"}, nil))
	mu.Lock()
	l, err := load()
	if err == nil {
		l.skill("pdf").Hash = ""
		err = l.save()
	}
	mu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(skillDir("pdf"), "forms.md"), "maybe mine")
	if s := skillView(t, "pdf"); s.Edited {
		t.Fatal("pdf with no hash is said to be changed")
	}
	version = "two"
	ok(t)(UpdateSkill("pdf", false))
	got := keptBackups(t, "pdf")
	if len(got) != 1 || read(t, got[0]) != "maybe mine" {
		t.Fatalf("what the update replaced isn't in the backups: %v", got)
	}
}

// The page checks the skills from GitHub by itself when they weren't
// checked since magpie started, or not for checkEvery; a library with none
// from there has nothing to check.
func TestCheckDue(t *testing.T) {
	sandbox(t)
	checkedAt.Store(0)
	t.Cleanup(func() { checkedAt.Store(0) })
	version := "one"
	fakeSkillTarball(t, &version)
	if v, _ := Read(nil); v.CheckDue {
		t.Fatal("due with no skills")
	}
	ok(t)(InstallSkills("owner/repo", []string{"skills/pdf"}, nil))
	if v, _ := Read(nil); !v.CheckDue {
		t.Fatal("not due before any check")
	}
	checkedAt.Store(time.Now().Add(-time.Hour).UnixNano())
	if v, _ := Read(nil); v.CheckDue {
		t.Fatal("due an hour after a check")
	}
	checkedAt.Store(time.Now().Add(-checkEvery - time.Minute).UnixNano())
	if v, _ := Read(nil); !v.CheckDue {
		t.Fatal("not due a day after a check")
	}
}

// A check says it was made: the page doesn't check again as it opens.
func TestCheckSkillsMarksItDone(t *testing.T) {
	sandbox(t)
	checkedAt.Store(0)
	t.Cleanup(func() { checkedAt.Store(0) })
	fakeSkillRepo(t, map[string]string{"skills/pdf/SKILL.md": "---\nname: pdf\ndescription: PDFs\n---\n"})
	ok(t)(InstallSkills("owner/marks", []string{"skills/pdf"}, nil))
	if _, err := CheckSkills(); err != nil {
		t.Fatal(err)
	}
	if v, _ := Read(nil); v.CheckDue {
		t.Fatal("due right after a check")
	}
}

// A copy with a folder that can't be read can't be told unchanged (#1102):
// an edit may be in it. The skill's edit state is then unknown, so an
// update keeps the library's version aside, and the sync keeps the copy.
func TestEditStateUnknownForAnUnreadableCopy(t *testing.T) {
	h := sandbox(t)
	version := "one"
	fakeSkillTarball(t, &version)
	ok(t)(InstallSkills("owner/repo", []string{"skills/pdf"}, []string{"claude"}))
	ok(t)(SetSkillHow("", HowCopy))
	p := filepath.Join(h, ".claude/skills/pdf")
	if linked(p) {
		t.Fatal("claude's pdf is still a link")
	}
	edit := filepath.Join(p, "scripts/run.sh")
	write(t, edit, "echo mine\n")
	later := time.Now().Add(2 * time.Second)
	os.Chtimes(edit, later, later)
	blockSkillSubtree(t, h, filepath.Join(p, "scripts"))
	l, err := load()
	if err != nil {
		t.Fatal(err)
	}
	s := l.skill("pdf")
	if s == nil {
		t.Fatal("no pdf in the library")
	}
	if edited, known := l.editState(s, Targets()); edited || known {
		t.Fatalf("an unreadable copy's state: edited %v, known %v; want unknown", edited, known)
	}
}

// A skill installed by an earlier magpie has a Hash that counts the file
// managers' files, a .DS_Store among them. Once those are left out of the
// hash, the recorded one still has to match, or every untouched skill reads
// as changed here after the update.
func TestSkillKeepsAHashedFileManagerFile(t *testing.T) {
	sandbox(t)
	version := "one"
	fakeSkillTarball(t, &version)
	ok(t)(InstallSkills("owner/repo", []string{"skills/pdf"}, nil))
	lib := skillDir("pdf")
	write(t, filepath.Join(lib, ".DS_Store"), "finder")
	l, err := load()
	if err != nil {
		t.Fatal(err)
	}
	s := l.skill("pdf")
	if s == nil {
		t.Fatal("no pdf in the library")
	}
	s.Own = "" // an earlier magpie didn't keep it
	s.Hash = legacyHashFiles(lib, false)
	if err := l.save(); err != nil {
		t.Fatal(err)
	}
	if v := skillView(t, "pdf"); v.Edited {
		t.Fatal("a hash recorded with .DS_Store in it reads as an edit")
	}

	// a real edit is still found
	write(t, filepath.Join(lib, "forms.md"), "changed here\n")
	if v := skillView(t, "pdf"); !v.Edited {
		t.Error("an edit beside the file manager's file went unnoticed")
	}
}

// An update of one skill says whether it brought anything: the GUI tells
// "updated" from "already up to date" by Current (zhexuanliuoutl1 on X).
func TestUpdateSkillSaysWhenNothingChanged(t *testing.T) {
	sandbox(t)
	version := "one"
	fakeSkillTarball(t, &version)
	ok(t)(InstallSkills("owner/current", []string{"skills/pdf"}, []string{"claude"}))
	if res := ok(t)(UpdateSkill("pdf", false)); !slices.Equal(res.Current, []string{"pdf"}) {
		t.Errorf("nothing new on GitHub: current %v", res.Current)
	}
	version = "two"
	if res := ok(t)(UpdateSkill("pdf", false)); len(res.Current) != 0 {
		t.Errorf("a changed skill is said to be current: %v", res.Current)
	}
	if res := ok(t)(UpdateSkill("pdf", false)); !slices.Equal(res.Current, []string{"pdf"}) {
		t.Errorf("updated again: current %v", res.Current)
	}
}

func fakeCountedSkillTarball(t *testing.T, repos map[string]map[string]string) (*sync.Mutex, map[string]int, map[string]bool) {
	t.Helper()
	var fmu sync.Mutex
	hits := map[string]int{}
	failRepo := map[string]bool{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		repo := strings.TrimPrefix(r.URL.Path, "/")
		if i := strings.IndexByte(repo, '/'); i >= 0 {
			// paths are /<owner>/<repo>/<ref>
			parts := strings.Split(repo, "/")
			if len(parts) >= 2 {
				repo = parts[0] + "/" + parts[1]
			}
		}
		fmu.Lock()
		hits[repo]++
		bad := failRepo[repo]
		src := repos[repo]
		copied := make(map[string]string, len(src))
		for k, v := range src {
			copied[k] = v
		}
		fmu.Unlock()
		if bad {
			w.WriteHeader(http.StatusInternalServerError)
			w.Write([]byte("boom"))
			return
		}
		w.Write(tarball(t, copied))
	}))
	t.Cleanup(srv.Close)
	old := tarballURL
	tarballURL = func(repo, ref string) string { return srv.URL + "/" + repo + "/" + ref }
	t.Cleanup(func() { tarballURL = old })
	return &fmu, hits, failRepo
}

func TestUpdateReportsEditedSkills(t *testing.T) {
	sandbox(t)
	repos := map[string]map[string]string{
		"owner/repo": {
			"skills/zeta/SKILL.md":  "---\nname: zeta\ndescription: Zeta one\n---\n",
			"skills/zeta/forms.md":  "zeta one",
			"skills/alpha/SKILL.md": "---\nname: alpha\ndescription: Alpha one\n---\n",
			"skills/alpha/forms.md": "alpha one",
			"skills/docx/SKILL.md":  "---\nname: docx\ndescription: Word one\n---\n",
			"skills/docx/forms.md":  "docx one",
			"skills/gone/SKILL.md":  "---\nname: gone\ndescription: Gone one\n---\n",
		},
		"owner/bad": {
			"skills/bad/SKILL.md": "---\nname: bad\ndescription: Bad one\n---\n",
		},
	}
	fmu, _, failRepo := fakeCountedSkillTarball(t, repos)
	ok(t)(InstallSkills("owner/repo", []string{"skills/zeta", "skills/alpha", "skills/docx", "skills/gone"}, []string{"claude"}))
	ok(t)(InstallSkills("owner/bad", []string{"skills/bad"}, []string{"claude"}))

	write(t, filepath.Join(skillDir("zeta"), "forms.md"), "my zeta")
	write(t, filepath.Join(skillDir("alpha"), "forms.md"), "my alpha")

	fmu.Lock()
	repos["owner/repo"]["skills/zeta/forms.md"] = "zeta two"
	repos["owner/repo"]["skills/alpha/forms.md"] = "alpha two"
	repos["owner/repo"]["skills/docx/forms.md"] = "docx two"
	delete(repos["owner/repo"], "skills/gone/SKILL.md")
	failRepo["owner/bad"] = true
	fmu.Unlock()

	res := ok(t)(UpdateSkills())
	if !slices.Equal(res.Edited, []string{"alpha", "zeta"}) {
		t.Errorf("UpdateSkills edited = %v, want [alpha zeta]", res.Edited)
	}
	if !slices.Equal(res.Updated, []string{"docx"}) {
		t.Errorf("UpdateSkills updated = %v, want [docx]", res.Updated)
	}
	if !slices.Equal(res.Gone, []string{"gone"}) {
		t.Errorf("UpdateSkills gone = %v, want [gone]", res.Gone)
	}
	for _, want := range []string{"skill:alpha", "skill:bad", "skill:zeta"} {
		if !slices.ContainsFunc(res.Unupdated, func(p Problem) bool { return p.What == want }) {
			t.Errorf("UpdateSkills unupdated %+v missing %s", res.Unupdated, want)
		}
	}
	if slices.ContainsFunc(res.Unupdated, func(p Problem) bool { return p.What == "skill:docx" || p.What == "skill:gone" }) {
		t.Errorf("UpdateSkills unupdated %+v unexpectedly includes docx or gone", res.Unupdated)
	}

	some := ok(t)(UpdateSomeSkills([]string{"zeta", "alpha", "docx"}))
	if !slices.Equal(some.Edited, []string{"alpha", "zeta"}) {
		t.Errorf("UpdateSomeSkills edited = %v, want [alpha zeta]", some.Edited)
	}
	if !slices.Equal(some.Updated, []string{"docx"}) {
		t.Errorf("UpdateSomeSkills updated = %v, want [docx]", some.Updated)
	}
	if len(some.Unupdated) != 2 {
		t.Errorf("UpdateSomeSkills unupdated = %+v, want alpha and zeta", some.Unupdated)
	}

	clean := ok(t)(UpdateSomeSkills([]string{"docx"}))
	if len(clean.Edited) != 0 {
		t.Errorf("clean UpdateSomeSkills edited = %v, want empty", clean.Edited)
	}
	raw, err := json.Marshal(clean)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), `"edited"`) {
		t.Errorf("clean UpdateSomeSkills JSON included edited: %s", raw)
	}
}

func TestUpdateSomeSkillsReplacing(t *testing.T) {
	if _, err := UpdateSomeSkillsReplacing(nil); err == nil || !strings.Contains(err.Error(), "no skills to update") {
		t.Fatalf("UpdateSomeSkillsReplacing(nil) = %v, want error containing 'no skills to update'", err)
	}
	if _, err := UpdateSomeSkillsReplacing([]string{}); err == nil || !strings.Contains(err.Error(), "no skills to update") {
		t.Fatalf("UpdateSomeSkillsReplacing([]) = %v, want error containing 'no skills to update'", err)
	}

	h := sandbox(t)
	repos := map[string]map[string]string{
		"owner/repo": {
			"skills/pdf/SKILL.md":   "---\nname: pdf\ndescription: PDFs one\n---\n",
			"skills/pdf/forms.md":   "forms one",
			"skills/docx/SKILL.md":  "---\nname: docx\ndescription: Word one\n---\n",
			"skills/docx/forms.md":  "docx one",
			"skills/extra/SKILL.md": "---\nname: extra\ndescription: Extra one\n---\n",
			"skills/extra/forms.md": "extra one",
		},
	}
	fmu, hits, _ := fakeCountedSkillTarball(t, repos)
	ok(t)(InstallSkills("owner/repo", []string{"skills/pdf", "skills/docx", "skills/extra"}, []string{"claude"}))

	write(t, filepath.Join(skillDir("pdf"), "forms.md"), "my pdf forms")
	write(t, filepath.Join(skillDir("pdf"), "node_modules", "pkg", "index.js"), "module.exports = 42;\n")
	write(t, filepath.Join(skillDir("docx"), "forms.md"), "my docx forms")
	write(t, filepath.Join(skillDir("extra"), "forms.md"), "my extra forms")

	fmu.Lock()
	repos["owner/repo"]["skills/pdf/SKILL.md"] = "---\nname: pdf\ndescription: PDFs two\n---\n"
	repos["owner/repo"]["skills/pdf/forms.md"] = "forms two"
	repos["owner/repo"]["skills/docx/SKILL.md"] = "---\nname: docx\ndescription: Word two\n---\n"
	repos["owner/repo"]["skills/docx/forms.md"] = "docx two"
	repos["owner/repo"]["skills/extra/forms.md"] = "extra two"
	clear(hits)
	fmu.Unlock()

	res := ok(t)(UpdateSomeSkillsReplacing([]string{"pdf", "docx"}))
	fmu.Lock()
	gotHits := hits["owner/repo"]
	fmu.Unlock()
	if gotHits != 1 {
		t.Errorf("tarball fetches for owner/repo = %d, want 1", gotHits)
	}
	if !slices.Equal(res.Updated, []string{"docx", "pdf"}) {
		t.Errorf("updated = %v, want [docx pdf]", res.Updated)
	}
	if len(res.Edited) != 0 || len(res.Unupdated) != 0 || len(res.Warned) != 0 {
		t.Errorf("unexpected edited/unupdated/warned: %+v", res)
	}
	if got := read(t, filepath.Join(skillDir("pdf"), "forms.md")); got != "forms two" {
		t.Fatalf("pdf forms.md = %q, want %q", got, "forms two")
	}
	if got := read(t, filepath.Join(skillDir("docx"), "forms.md")); got != "docx two" {
		t.Fatalf("docx forms.md = %q, want %q", got, "docx two")
	}
	if got := read(t, filepath.Join(skillDir("extra"), "forms.md")); got != "my extra forms" {
		t.Fatalf("untouched extra forms.md = %q, want %q", got, "my extra forms")
	}
	if got := read(t, filepath.Join(skillDir("pdf"), "node_modules", "pkg", "index.js")); got != "module.exports = 42;\n" {
		t.Fatalf("node_modules file not carried: %q", got)
	}
	if got := keptBackups(t, "pdf"); len(got) != 1 || read(t, got[0]) != "my pdf forms" {
		t.Fatalf("pdf backup missing: %v", got)
	}
	if got := keptBackups(t, "docx"); len(got) != 1 || read(t, got[0]) != "my docx forms" {
		t.Fatalf("docx backup missing: %v", got)
	}
	if s := skillView(t, "pdf"); s.Edited || s.Description != "PDFs two" {
		t.Errorf("pdf after replace: %+v", s)
	}
	if s := skillView(t, "docx"); s.Edited || s.Description != "Word two" {
		t.Errorf("docx after replace: %+v", s)
	}
	if s := skillView(t, "extra"); !s.Edited {
		t.Errorf("extra should stay edited: %+v", s)
	}
	if !ours(filepath.Join(h, ".claude/skills/pdf"), "pdf") {
		t.Error("claude's link went in the replace")
	}
}

func TestUpdateSomeSkillsReplacingHoldsNewWarnings(t *testing.T) {
	sandbox(t)
	forgetAutoUpdate(t)
	addr, commit := gitRepo(t, map[string]string{"skills/pdf/SKILL.md": cleanPDF})
	ok(t)(InstallSkills(addr, []string{"skills/pdf"}, []string{"claude"}))
	write(t, filepath.Join(skillDir("pdf"), "SKILL.md"), cleanPDF+"Mine.\n")
	commit(map[string]string{"skills/pdf/setup.md": loader})

	res := ok(t)(UpdateSomeSkillsReplacing([]string{"pdf"}))
	if len(res.Updated) != 0 {
		t.Errorf("updated = %v, want empty", res.Updated)
	}
	if len(res.Edited) != 0 {
		t.Errorf("edited = %v, want empty", res.Edited)
	}
	if len(res.Unupdated) != 0 {
		t.Errorf("unupdated = %+v, want empty", res.Unupdated)
	}
	if len(res.Warned) != 1 || res.Warned[0].Name != "pdf" || res.Warned[0].Seen == "" {
		t.Fatalf("warned = %+v, want pdf with Seen", res.Warned)
	}
	if got := read(t, filepath.Join(skillDir("pdf"), "SKILL.md")); got != cleanPDF+"Mine.\n" {
		t.Fatalf("local edit overwritten despite new warning: %q", got)
	}
	if _, err := os.Stat(filepath.Join(skillDir("pdf"), "setup.md")); err == nil {
		t.Fatal("setup.md written despite new warning")
	}
	v := skillView(t, "pdf")
	if !v.Edited || v.Check == nil || v.Check.Held == nil || v.Check.Held.Seen != res.Warned[0].Seen {
		t.Fatalf("skill check not held: edited=%v check=%+v", v.Edited, v.Check)
	}
	if got, _ := filepath.Glob(filepath.Join(BackupDir(), "*", "library", "skills", "pdf", "SKILL.md")); len(got) != 0 {
		t.Errorf("unexpected backup when update was held: %v", got)
	}
}

func TestUpdateRecoveredEditedSkillClearsGone(t *testing.T) {
	sandbox(t)
	repos := map[string]map[string]string{
		"owner/repo": {
			"skills/pdf/SKILL.md": "---\nname: pdf\ndescription: PDFs one\n---\n",
			"skills/pdf/forms.md": "forms one",
		},
	}
	fmu, _, _ := fakeCountedSkillTarball(t, repos)
	ok(t)(InstallSkills("owner/repo", []string{"skills/pdf"}, []string{"claude"}))
	write(t, filepath.Join(skillDir("pdf"), "forms.md"), "my pdf")

	fmu.Lock()
	delete(repos["owner/repo"], "skills/pdf/SKILL.md")
	fmu.Unlock()
	goneRes := ok(t)(UpdateSkills())
	if !slices.Equal(goneRes.Gone, []string{"pdf"}) {
		t.Fatalf("first update gone = %v, want [pdf]", goneRes.Gone)
	}
	if s := skillView(t, "pdf"); s.Gone == "" || s.Check == nil || s.Check.Status != "gone" {
		t.Fatalf("pdf should be marked gone before recovery: gone=%q check=%+v", s.Gone, s.Check)
	}

	fmu.Lock()
	repos["owner/repo"]["skills/pdf/SKILL.md"] = "---\nname: pdf\ndescription: PDFs two\n---\n"
	repos["owner/repo"]["skills/pdf/forms.md"] = "forms two"
	fmu.Unlock()
	recRes := ok(t)(UpdateSkills())
	if !slices.Equal(recRes.Edited, []string{"pdf"}) {
		t.Fatalf("recovered edited = %v, want [pdf]", recRes.Edited)
	}
	if len(recRes.Gone) != 0 {
		t.Fatalf("recovered gone = %v, want empty", recRes.Gone)
	}
	if s := skillView(t, "pdf"); s.Gone != "" || (s.Check != nil && s.Check.Status == "gone") {
		t.Fatalf("pdf still stuck gone after recovery: gone=%q check=%+v", s.Gone, s.Check)
	}
	if got := read(t, filepath.Join(skillDir("pdf"), "forms.md")); got != "my pdf" {
		t.Fatalf("local edit overwritten on recovery: %q", got)
	}
}

func TestUpdateRescindedWarningClearsHeld(t *testing.T) {
	sandbox(t)
	forgetAutoUpdate(t)
	repos := map[string]map[string]string{
		"owner/repo": {
			"skills/pdf/SKILL.md": cleanPDF,
		},
	}
	fmu, _, _ := fakeCountedSkillTarball(t, repos)
	ok(t)(InstallSkills("owner/repo", []string{"skills/pdf"}, []string{"claude"}))
	write(t, filepath.Join(skillDir("pdf"), "SKILL.md"), cleanPDF+"Mine.\n")

	fmu.Lock()
	repos["owner/repo"]["skills/pdf/setup.md"] = loader
	fmu.Unlock()
	heldRes := ok(t)(UpdateSkills())
	if !slices.Equal(heldRes.Edited, []string{"pdf"}) {
		t.Fatalf("held round edited = %v, want [pdf]", heldRes.Edited)
	}
	if s := skillView(t, "pdf"); s.Check == nil || s.Check.Held == nil {
		t.Fatalf("expected stale Held check after warned fetch, got %+v", s.Check)
	}

	fmu.Lock()
	delete(repos["owner/repo"], "skills/pdf/setup.md")
	repos["owner/repo"]["skills/pdf/SKILL.md"] = cleanPDF + "Clean v2.\n"
	fmu.Unlock()
	cleanRes := ok(t)(UpdateSkills())
	if !slices.Equal(cleanRes.Edited, []string{"pdf"}) {
		t.Fatalf("clean round edited = %v, want [pdf]", cleanRes.Edited)
	}
	if len(cleanRes.Warned) != 0 {
		t.Fatalf("clean round warned = %+v, want empty", cleanRes.Warned)
	}
	if s := skillView(t, "pdf"); s.Check != nil && s.Check.Held != nil {
		t.Fatalf("stale Held check was not cleared: %+v", s.Check)
	}
	if got := read(t, filepath.Join(skillDir("pdf"), "SKILL.md")); got != cleanPDF+"Mine.\n" {
		t.Fatalf("local edit overwritten when warning was rescinded: %q", got)
	}
}

func TestUpdateSomeSkillsReplacingReportsBackedUpPlainAndMissing(t *testing.T) {
	sandbox(t)
	repos := map[string]map[string]string{
		"owner/repo": {
			"skills/kept-ed/SKILL.md":  "---\nname: kept-ed\ndescription: Kept one\n---\n",
			"skills/kept-ed/forms.md":  "kept one",
			"skills/reverted/SKILL.md": "---\nname: reverted\ndescription: Reverted one\n---\n",
			"skills/reverted/forms.md": "reverted one",
			"skills/removed/SKILL.md":  "---\nname: removed\ndescription: Removed one\n---\n",
		},
	}
	fmu, _, _ := fakeCountedSkillTarball(t, repos)
	ok(t)(InstallSkills("owner/repo", []string{"skills/kept-ed", "skills/reverted", "skills/removed"}, []string{"claude"}))

	write(t, filepath.Join(skillDir("kept-ed"), "forms.md"), "my kept edit")
	// Edit reverted, then restore exact fetched bytes before Round 2.
	write(t, filepath.Join(skillDir("reverted"), "forms.md"), "temp edit")
	write(t, filepath.Join(skillDir("reverted"), "forms.md"), "reverted one")
	ok(t)(RemoveSkills([]string{"removed"}))

	mu.Lock()
	l, err := load()
	if err == nil {
		l.Skills = append(l.Skills, &Skill{Name: "local-only"})
		err = l.save()
	}
	mu.Unlock()
	if err != nil {
		t.Fatal(err)
	}

	fmu.Lock()
	repos["owner/repo"]["skills/kept-ed/forms.md"] = "kept two"
	repos["owner/repo"]["skills/reverted/forms.md"] = "reverted two"
	fmu.Unlock()

	res := ok(t)(UpdateSomeSkillsReplacing([]string{"kept-ed", "reverted", "removed", "removed", "local-only"}))
	if !slices.Equal(res.Updated, []string{"kept-ed", "reverted"}) {
		t.Errorf("updated = %v, want [kept-ed reverted]", res.Updated)
	}
	if !slices.Equal(res.BackedUp, []string{"kept-ed"}) {
		t.Errorf("backedUp = %v, want [kept-ed]", res.BackedUp)
	}
	if got := keptBackups(t, "kept-ed"); len(got) != 1 || read(t, got[0]) != "my kept edit" {
		t.Errorf("kept-ed backups = %v, want 1 with local edit", got)
	}
	if got := keptBackups(t, "reverted"); len(got) != 0 {
		t.Errorf("reverted backups = %v, want none", got)
	}
	var removedCount, localCount int
	for _, p := range res.Unupdated {
		if p.What == "skill:removed" && p.Error == "no skill called removed" {
			removedCount++
		}
		if p.What == "skill:local-only" && p.Error == "local-only isn't from GitHub or a git repository; it's kept as it is" {
			localCount++
		}
	}
	if removedCount != 1 || localCount != 1 || len(res.Unupdated) != 2 {
		t.Errorf("unupdated = %+v, want exact single entries for removed and local-only", res.Unupdated)
	}
}
