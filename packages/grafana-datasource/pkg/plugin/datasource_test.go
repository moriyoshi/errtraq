package plugin

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/grafana/grafana-plugin-sdk-go/backend"
	"github.com/grafana/grafana-plugin-sdk-go/data"
)

// fakeErrtraq answers the routes the plugin calls and records what it was asked.
type fakeErrtraq struct {
	mu       sync.Mutex
	requests []*http.Request
	handler  func(w http.ResponseWriter, r *http.Request)
}

func (f *fakeErrtraq) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	f.requests = append(f.requests, r)
	f.mu.Unlock()
	if r.Header.Get("Authorization") == "" {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"detail":"Unauthorized"}`))
		return
	}
	f.handler(w, r)
}

func (f *fakeErrtraq) last() *http.Request {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.requests[len(f.requests)-1]
}

func writeJSON(w http.ResponseWriter, status int, body string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write([]byte(body))
}

func newDatasource(t *testing.T, handler func(w http.ResponseWriter, r *http.Request), jsonData string, secure map[string]string) (*Datasource, *fakeErrtraq) {
	t.Helper()
	fake := &fakeErrtraq{handler: handler}
	server := httptest.NewServer(fake)
	t.Cleanup(server.Close)
	if jsonData == "" {
		jsonData = `{"orgSlug":"acme"}`
	}
	var settings map[string]any
	if err := json.Unmarshal([]byte(jsonData), &settings); err != nil {
		t.Fatal(err)
	}
	settings["url"] = server.URL
	raw, _ := json.Marshal(settings)
	if secure == nil {
		secure = map[string]string{"apiToken": "static-token"}
	}
	instance, err := NewDatasource(context.Background(), backend.DataSourceInstanceSettings{
		JSONData:                raw,
		DecryptedSecureJSONData: secure,
	})
	if err != nil {
		t.Fatal(err)
	}
	return instance.(*Datasource), fake
}

var window = backend.TimeRange{
	From: time.Date(2026, 12, 6, 0, 0, 0, 0, time.UTC),
	To:   time.Date(2026, 12, 6, 6, 0, 0, 0, time.UTC),
}

func run(t *testing.T, d *Datasource, query string, headers map[string]string) backend.DataResponse {
	t.Helper()
	req := &backend.QueryDataRequest{
		Headers: headers,
		Queries: []backend.DataQuery{{RefID: "A", JSON: []byte(query), TimeRange: window, Interval: 30 * time.Second}},
	}
	res, err := d.QueryData(context.Background(), req)
	if err != nil {
		t.Fatal(err)
	}
	return res.Responses["A"]
}

func TestSettings(t *testing.T) {
	load := func(jsonData string, secure map[string]string) error {
		_, err := LoadSettings(backend.DataSourceInstanceSettings{JSONData: []byte(jsonData), DecryptedSecureJSONData: secure})
		return err
	}
	token := map[string]string{"apiToken": "t"}
	for name, c := range map[string]struct {
		json   string
		secure map[string]string
		want   string
	}{
		"no url":            {`{"orgSlug":"acme"}`, token, "Errtraq URL"},
		"no organization":   {`{"url":"https://e.example"}`, token, "organization"},
		"no credential":     {`{"url":"https://e.example","orgSlug":"acme"}`, nil, "API token"},
		"bad token choice":  {`{"url":"https://e.example","orgSlug":"acme","oauthPassThru":true,"forwardedToken":"refresh"}`, nil, "access or id"},
		"forwarding only":   {`{"url":"https://e.example","orgSlug":"acme","oauthPassThru":true}`, nil, ""},
		"static token only": {`{"url":"https://e.example","orgSlug":"acme"}`, token, ""},
	} {
		err := load(c.json, c.secure)
		if c.want == "" && err != nil {
			t.Errorf("%s: %v", name, err)
		}
		if c.want != "" && (err == nil || !strings.Contains(err.Error(), c.want)) {
			t.Errorf("%s: got %v, want an error about %q", name, err, c.want)
		}
	}
}

func TestBearer(t *testing.T) {
	headers := func(h map[string]string) func(string) string {
		return func(k string) string { return h[k] }
	}
	static := Settings{APIToken: "static"}
	forward := Settings{OAuthPassThru: true, ForwardedToken: "access", APIToken: "static"}
	forwardID := Settings{OAuthPassThru: true, ForwardedToken: "id", APIToken: "static"}
	user := map[string]string{
		backend.OAuthIdentityTokenHeaderName:   "Bearer user-access",
		backend.OAuthIdentityIDTokenHeaderName: "user-id",
	}
	for name, c := range map[string]struct {
		s    Settings
		h    map[string]string
		want string
	}{
		"no forwarding ignores the user":    {static, user, "static"},
		"the user's access token":           {forward, user, "user-access"},
		"the user's ID token":               {forwardID, user, "user-id"},
		"no user: the API token":            {forward, map[string]string{}, "static"},
		"a user without an ID token: none":  {forwardID, map[string]string{backend.OAuthIdentityTokenHeaderName: "Bearer a"}, ""},
		"a non-Bearer access token: none":   {forward, map[string]string{backend.OAuthIdentityTokenHeaderName: "Basic abc"}, ""},
		"forwarding without a token at all": {Settings{OAuthPassThru: true, ForwardedToken: "access"}, map[string]string{}, ""},
	} {
		if got := c.s.Bearer(headers(c.h)); got != c.want {
			t.Errorf("%s: got %q, want %q", name, got, c.want)
		}
	}
}

func TestIssuesPagesThroughCursorsWithTheRange(t *testing.T) {
	d, fake := newDatasource(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/0/organizations/acme/issues/" {
			writeJSON(w, 404, `{"detail":"Not found"}`)
			return
		}
		if r.URL.Query().Get("cursor") == "" {
			w.Header().Set("Link", `<x>; rel="previous"; results="false"; cursor="", <x>; rel="next"; results="true"; cursor="c2"`)
			writeJSON(w, 200, `[{"id":"1","title":"boom","level":"error","status":"unresolved","count":"7","firstSeen":"2026-12-05T10:00:00.000Z","lastSeen":"2026-12-06T01:00:00.000Z"}]`)
			return
		}
		writeJSON(w, 200, `[{"id":"2","title":"bang","level":"warning","status":"unresolved","count":"2","firstSeen":"bad","lastSeen":"2026-12-06T02:00:00Z"}]`)
	}, "", nil)
	res := run(t, d, `{"queryType":"issues","projectId":"5","query":"is:unresolved","sort":"freq","limit":500}`, nil)
	if res.Error != nil {
		t.Fatal(res.Error)
	}
	frame := res.Frames[0]
	if rows, _ := frame.RowLen(); rows != 2 {
		t.Fatalf("rows: %d", rows)
	}
	if got := frame.Fields[5].At(0).(int64); got != 7 {
		t.Errorf("count: %d", got)
	}
	if frame.Fields[6].At(1).(*time.Time) != nil {
		t.Errorf("an unparsable time is null")
	}
	q := fake.last().URL.Query()
	for key, want := range map[string]string{
		"project": "5", "query": "is:unresolved", "sort": "freq", "cursor": "c2",
		"start": "2026-12-06T00:00:00Z", "end": "2026-12-06T06:00:00Z", "limit": "100",
	} {
		if q.Get(key) != want {
			t.Errorf("%s = %q, want %q", key, q.Get(key), want)
		}
	}
	if got := fake.last().Header.Get("Authorization"); got != "Bearer static-token" {
		t.Errorf("Authorization: %q", got)
	}
}

func TestIssuesWithoutTheRangeAndWithABadSort(t *testing.T) {
	d, fake := newDatasource(t, func(w http.ResponseWriter, r *http.Request) { writeJSON(w, 200, `[]`) }, "", nil)
	if res := run(t, d, `{"queryType":"issues","projectId":"5","ignoreTimeRange":true}`, nil); res.Error != nil {
		t.Fatal(res.Error)
	}
	if fake.last().URL.Query().Has("start") {
		t.Errorf("ignoreTimeRange still sent start")
	}
	if res := run(t, d, `{"queryType":"issues","projectId":"5","sort":"priority"}`, nil); res.Error == nil || res.Status != backend.StatusBadRequest {
		t.Errorf("an unknown sort must fail: %+v", res)
	}
	if res := run(t, d, `{"queryType":"issues"}`, nil); res.Error == nil || !strings.Contains(res.Error.Error(), "project") {
		t.Errorf("no project must fail: %+v", res)
	}
}

func TestEventsTable(t *testing.T) {
	d, fake := newDatasource(t, func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, `{"data":[{"timestamp":"2026-12-06T01:02:03Z","title":"boom","environment":null,"count":3}],"meta":{}}`)
	}, "", nil)
	res := run(t, d, `{"queryType":"events","projectId":"5","query":"level:error","fields":["timestamp","title","environment","count"],"limit":500}`, nil)
	if res.Error != nil {
		t.Fatal(res.Error)
	}
	frame := res.Frames[0]
	if got := frame.Fields[0].At(0).(*time.Time); got == nil || got.Second() != 3 {
		t.Errorf("timestamp: %v", got)
	}
	if got := frame.Fields[1].At(0).(*string); *got != "boom" {
		t.Errorf("title: %v", *got)
	}
	if frame.Fields[2].At(0).(*string) != nil {
		t.Errorf("a null column stays null")
	}
	if got := frame.Fields[3].At(0).(*string); *got != "3" {
		t.Errorf("a number column: %v", *got)
	}
	q := fake.last().URL.Query()
	if q.Get("per_page") != "100" || strings.Join(q["field"], ",") != "timestamp,title,environment,count" || q.Get("query") != "level:error" {
		t.Errorf("query: %v", q)
	}
}

func TestEventCountsAsAWideFrame(t *testing.T) {
	d, fake := newDatasource(t, func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, `{
			"7": {"data": [[1765000800, [{"count": 1}]], [1765004400, [{"count": 4}]]], "order": 1},
			"3": {"data": [[1765000800, [{"count": 9}]], [1765004400, [{"count": 0}]]], "order": 0}
		}`)
	}, "", nil)
	res := run(t, d, `{"queryType":"eventCounts","projectId":"5","groupBy":"issue","top":20}`, nil)
	if res.Error != nil {
		t.Fatal(res.Error)
	}
	frame := res.Frames[0]
	if frame.Meta.Type != data.FrameTypeTimeSeriesWide || len(frame.Fields) != 3 {
		t.Fatalf("frame: %v fields, %v", len(frame.Fields), frame.Meta.Type)
	}
	// Errtraq's order wins: issue 3 first.
	if frame.Fields[1].Labels["issue"] != "3" || frame.Fields[1].At(0).(int64) != 9 {
		t.Errorf("first series: %v", frame.Fields[1].Labels)
	}
	if got := frame.Fields[0].At(1).(time.Time); got.Unix() != 1765004400 {
		t.Errorf("time: %v", got)
	}
	q := fake.last().URL.Query()
	if q.Get("topEvents") != "10" || q.Get("interval") != "1h" || strings.Join(q["field"], ",") != "count(),issue" || q.Get("start") != "2026-12-06T00:00:00Z" {
		t.Errorf("query: %v", q)
	}
}

func TestOneIssuesCounts(t *testing.T) {
	d, fake := newDatasource(t, func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, `{"data": [[1765000800, [{"count": 2}]]]}`)
	}, "", nil)
	res := run(t, d, `{"queryType":"eventCounts","projectId":"5","query":"issue:42"}`, nil)
	if res.Error != nil {
		t.Fatal(res.Error)
	}
	if got := res.Frames[0].Fields[1].At(0).(int64); got != 2 {
		t.Errorf("count: %d", got)
	}
	if q := fake.last().URL.Query(); q.Has("field") || q.Get("query") != "issue:42" {
		t.Errorf("query: %v", q)
	}
}

func TestErrtraqsReasonReachesThePanel(t *testing.T) {
	d, _ := newDatasource(t, func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 400, `{"detail":"Event counts can be grouped by issue (or title) only"}`)
	}, "", nil)
	res := run(t, d, `{"queryType":"eventCounts","projectId":"5"}`, nil)
	if res.Error == nil || !strings.Contains(res.Error.Error(), "grouped by issue") || res.Status != backend.StatusBadRequest {
		t.Errorf("got %+v", res)
	}
}

func TestForwardedIdentityReachesErrtraq(t *testing.T) {
	d, fake := newDatasource(t, func(w http.ResponseWriter, r *http.Request) { writeJSON(w, 200, `[]`) },
		`{"orgSlug":"acme","oauthPassThru":true}`, map[string]string{"apiToken": "static-token"})
	run(t, d, `{"queryType":"issues","projectId":"5"}`, map[string]string{
		backend.OAuthIdentityTokenHeaderName: "Bearer user-token",
	})
	if got := fake.last().Header.Get("Authorization"); got != "Bearer user-token" {
		t.Errorf("as the user: %q", got)
	}
	run(t, d, `{"queryType":"issues","projectId":"5"}`, nil)
	if got := fake.last().Header.Get("Authorization"); got != "Bearer static-token" {
		t.Errorf("without a user: %q", got)
	}
	// Forwarding with no API token and no user: the panel says why, Errtraq is not called.
	noToken, fake2 := newDatasource(t, func(w http.ResponseWriter, r *http.Request) { writeJSON(w, 200, `[]`) },
		`{"orgSlug":"acme","oauthPassThru":true}`, map[string]string{})
	res := run(t, noToken, `{"queryType":"issues","projectId":"5"}`, nil)
	if res.Error == nil || res.Status != backend.StatusUnauthorized || len(fake2.requests) != 0 {
		t.Errorf("got %+v after %d requests", res, len(fake2.requests))
	}
}

func TestHealth(t *testing.T) {
	whoami := func(org string) func(w http.ResponseWriter, r *http.Request) {
		return func(w http.ResponseWriter, r *http.Request) {
			writeJSON(w, 200, fmt.Sprintf(`{"auth":{"scopes":["event:read"]},"user":{"id":"github:42","name":"The Octocat"},"errtraq":{"principal":{"kind":"errtraq","organization":{"id":"1","slug":%q}}}}`, org))
		}
	}
	d, _ := newDatasource(t, whoami("acme"), "", nil)
	res, _ := d.CheckHealth(context.Background(), &backend.CheckHealthRequest{})
	if res.Status != backend.HealthStatusOk || !strings.Contains(res.Message, "The Octocat") || !strings.Contains(res.Message, "event:read") {
		t.Errorf("got %+v", res)
	}
	other, _ := newDatasource(t, whoami("other"), "", nil)
	res, _ = other.CheckHealth(context.Background(), &backend.CheckHealthRequest{})
	if res.Status != backend.HealthStatusError || !strings.Contains(res.Message, `"other"`) {
		t.Errorf("a token for another organization must fail: %+v", res)
	}
}

type captured struct {
	responses []*backend.CallResourceResponse
}

func (c *captured) Send(r *backend.CallResourceResponse) error {
	c.responses = append(c.responses, r)
	return nil
}

func TestProjectsResource(t *testing.T) {
	d, _ := newDatasource(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("cursor") == "" {
			w.Header().Set("Link", `<x>; rel="next"; results="true"; cursor="p2"`)
			writeJSON(w, 200, `[{"id":"5","slug":"web","name":"Web"}]`)
			return
		}
		writeJSON(w, 200, `[{"id":"6","slug":"api","name":"API"}]`)
	}, "", nil)
	sender := &captured{}
	if err := d.CallResource(context.Background(), &backend.CallResourceRequest{Path: "projects", Method: "GET"}, sender); err != nil {
		t.Fatal(err)
	}
	var projects []projectJSON
	if err := json.Unmarshal(sender.responses[0].Body, &projects); err != nil || len(projects) != 2 || projects[1].Slug != "api" {
		t.Errorf("got %s", sender.responses[0].Body)
	}
}
