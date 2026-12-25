package screens

import (
	"fmt"
	"strings"
	"testing"

	tea "github.com/charmbracelet/bubbletea"

	"github.com/santifer/career-ops/dashboard/internal/data"
	"github.com/santifer/career-ops/dashboard/internal/model"
	"github.com/santifer/career-ops/dashboard/internal/theme"
)

func newModel(apps []model.CareerApplication) PipelineModel {
	return NewPipelineModel(theme.NewTheme("catppuccin-mocha"), apps, data.ComputeMetrics(apps), ".", 100, 30)
}

func press(m PipelineModel, key string) PipelineModel {
	msg := tea.KeyMsg{Type: tea.KeyRunes, Runes: []rune(key)}
	if key == "pgdown" {
		msg = tea.KeyMsg{Type: tea.KeyPgDown}
	}
	m, _ = m.Update(msg)
	return m
}

func manyApps(n int) []model.CareerApplication {
	var apps []model.CareerApplication
	for i := 1; i <= n; i++ {
		apps = append(apps, model.CareerApplication{Number: i, Company: fmt.Sprintf("Co%d", i), Role: "Engineer", Status: "Evaluated", Score: 3})
	}
	return apps
}

func TestTopTabHidesSkippedOffers(t *testing.T) {
	m := newModel([]model.CareerApplication{
		{Number: 1, Company: "A", Score: 4.5, Status: "SKIP"},
		{Number: 2, Company: "B", Score: 4.5, Status: "Evaluated"},
	})
	if got := m.countForFilter(filterTop); got != 1 {
		t.Errorf("top tab shows %d offers, want 1", got)
	}
}

func TestFlatViewSortsAcrossGroups(t *testing.T) {
	m := newModel([]model.CareerApplication{
		{Number: 1, Company: "A", Score: 3, Status: "Interview"},
		{Number: 2, Company: "B", Score: 5, Status: "Evaluated"},
	})
	m = press(m, "v")
	if m.filtered[0].Company != "B" {
		t.Errorf("flat view should put the highest score first, got %s", m.filtered[0].Company)
	}
	if app, _ := m.CurrentApp(); app.Company != "A" {
		t.Errorf("selection moved to %s", app.Company)
	}
}

func TestPageDownStopsAtTheEnd(t *testing.T) {
	m := newModel(manyApps(50))
	for i := 0; i < 20; i++ {
		m = press(m, "pgdown")
	}
	if app, _ := m.CurrentApp(); app.Number != 50 || !strings.Contains(m.View(), "Co50") {
		t.Errorf("last offer not selected and visible, got #%d", app.Number)
	}
}

func TestStatusPickerFitsOnScreen(t *testing.T) {
	m := press(newModel(manyApps(50)), "c")
	view := m.View()
	if got := strings.Count(view, "\n") + 1; got > m.height {
		t.Errorf("view is %d lines on a %d line screen", got, m.height)
	}
	if !strings.Contains(view, "SKIP") {
		t.Error("picker is missing options")
	}
}

func TestReloadKeepsSelectionAndTab(t *testing.T) {
	apps := manyApps(5)
	m := newModel(apps)
	m.activeTab = 1
	m.applyFilterAndSort()
	m.moveCursor(3)
	want, _ := m.CurrentApp()
	m.Reload(apps, data.ComputeMetrics(apps))
	if got, _ := m.CurrentApp(); got.Number != want.Number || m.activeTab != 1 {
		t.Errorf("got #%d on tab %d, want #%d on tab 1", got.Number, m.activeTab, want.Number)
	}
}
