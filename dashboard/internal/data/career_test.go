package data

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"
)

const tracker = `# Applications Tracker

| # | Date | Company | Role | Score | Status | PDF | Report | Notes |
|---|------|---------|------|-------|--------|-----|--------|-------|
| 7 | 2026-01-07 | Acme | Applied AI Engineer | 4.5/5 | Applied | ✅ | [007](reports/007-acme-2026-01-07.md) | applied via referral |
| 3 | 2026-01-03 | Beta | Platform Engineer | 3.9/5 | Evaluated | ❌ | - | no report |
`

func write(t *testing.T, root, name, content string) {
	t.Helper()
	path := filepath.Join(root, name)
	if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0644); err != nil {
		t.Fatal(err)
	}
}

func TestUpdateStatusChangesOnlyTheStatusColumn(t *testing.T) {
	for _, layout := range []string{"data/applications.md", "applications.md"} {
		root := t.TempDir()
		write(t, root, layout, tracker)
		apps := ParseApplications(root)
		if len(apps) != 2 || apps[0].Number != 7 {
			t.Fatalf("%s: unexpected apps: %+v", layout, apps)
		}
		if err := UpdateApplicationStatus(root, apps[0], "Interview"); err != nil {
			t.Fatal(err)
		}
		// Beta has no report link, so it can only be found by tracker number
		if err := UpdateApplicationStatus(root, apps[1], "Applied"); err != nil {
			t.Fatal(err)
		}
		got, _ := os.ReadFile(filepath.Join(root, layout))
		want := strings.Replace(tracker, "| Applied |", "| Interview |", 1)
		want = strings.Replace(want, "| Evaluated |", "| Applied |", 1)
		if string(got) != want {
			t.Errorf("%s: got\n%s\nwant\n%s", layout, got, want)
		}
	}
}

func TestEmptyTrackerIsNotAnError(t *testing.T) {
	root := t.TempDir()
	if ParseApplications(root) != nil {
		t.Error("a missing tracker should give nil")
	}
	write(t, root, "data/applications.md", "# Applications Tracker\n")
	if apps := ParseApplications(root); apps == nil || len(apps) != 0 {
		t.Errorf("an empty tracker should give an empty slice, got %v", apps)
	}
}

func TestReportSummaryReadsBothLanguages(t *testing.T) {
	root := t.TempDir()
	write(t, root, "en.md", "**Archetype:** LLMOps\n| **TL;DR** | Build things |\n")
	write(t, root, "es.md", "| **Arquetipo detectado** | LLMOps |\n")
	for _, name := range []string{"en.md", "es.md"} {
		if archetype, _, _, _ := LoadReportSummary(root, name); archetype != "LLMOps" {
			t.Errorf("%s: archetype = %q", name, archetype)
		}
	}
}

func TestJobURLFromScanHistory(t *testing.T) {
	root := t.TempDir()
	write(t, root, "data/applications.md", tracker)
	write(t, root, "data/scan-history.tsv", "https://jobs.example.com/1\t2026-01-01\tAshby\tPlatform Engineer\tBeta\tadded\n")
	if got := ParseApplications(root)[1].JobURL; got != "https://jobs.example.com/1" {
		t.Errorf("JobURL = %q", got)
	}
}

// Every status and alias in states.yml must resolve to its own group.
func TestNormalizeStatusMatchesStatesFile(t *testing.T) {
	content, err := os.ReadFile("../../../templates/states.yml")
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	checked := 0
	for _, line := range strings.Split(string(content), "\n") {
		line = strings.TrimSpace(line)
		if v, ok := strings.CutPrefix(line, "label: "); ok {
			names = []string{v}
		} else if v, ok := strings.CutPrefix(line, "aliases: "); ok {
			names = append(names, strings.Split(strings.Trim(v, "[]"), ", ")...)
		} else if group, ok := strings.CutPrefix(line, "dashboard_group: "); ok {
			for _, name := range names {
				checked++
				if got := NormalizeStatus(name); got != group {
					t.Errorf("NormalizeStatus(%q) = %q, want %q", name, got, group)
				}
			}
		}
	}
	if checked < 20 {
		t.Fatalf("only %d names checked, did states.yml change format?", checked)
	}
}

func TestTruncateKeepsValidUTF8(t *testing.T) {
	got := Truncate("Diseñador de años", 8)
	if got != "Diseñ..." || !utf8.ValidString(got) {
		t.Errorf("got %q", got)
	}
}
