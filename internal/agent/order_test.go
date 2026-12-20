package agent

import (
	"reflect"
	"testing"
)

func TestAgentListsFollowOperatorOrder(t *testing.T) {
	m := NewManager()
	for _, r := range []AgentRegistration{
		{UUID: "u-a", Name: "alpha", Group: "Asia"},
		{UUID: "u-b", Name: "bravo", Group: "Europe"},
		{UUID: "u-c", Name: "charlie", Group: "Asia"},
		{UUID: "u-d", Name: "delta", Group: "Europe"},
	} {
		m.RegisterAgent(r, nil)
	}

	names := func() []string {
		var out []string
		for _, a := range m.GetAgents() {
			out = append(out, a["name"].(string))
		}
		return out
	}

	// No order yet: by name.
	if got, want := names(), []string{"alpha", "bravo", "charlie", "delta"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("default order = %v, want %v", got, want)
	}

	// Operator order; "u-a" is left out and must sort last.
	m.SetAgentOrder([]string{"u-d", "u-c", "u-b"})
	if got, want := names(), []string{"delta", "charlie", "bravo", "alpha"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("names = %v, want %v", got, want)
	}

	var statusNames []string
	for _, s := range m.GetAgentStatusList() {
		statusNames = append(statusNames, s.Name)
	}
	if want := []string{"delta", "charlie", "bravo", "alpha"}; !reflect.DeepEqual(statusNames, want) {
		t.Fatalf("status list = %v, want %v", statusNames, want)
	}

	// Groups appear in the order of their first agent; agents keep the order
	// within their group, and sort_index carries the global position.
	groups := m.GetAgentGroups()
	var got [][]string
	var idx []int
	for _, g := range groups {
		row := []string{g["name"].(string)}
		for _, a := range g["agents"].([]map[string]any) {
			row = append(row, a["name"].(string))
			idx = append(idx, a["sort_index"].(int))
		}
		got = append(got, row)
	}
	want := [][]string{{"Europe", "delta", "bravo"}, {"Asia", "charlie", "alpha"}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("groups = %v, want %v", got, want)
	}
	if wantIdx := []int{0, 2, 1, 3}; !reflect.DeepEqual(idx, wantIdx) {
		t.Fatalf("sort_index = %v, want %v", idx, wantIdx)
	}
}
