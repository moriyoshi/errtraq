// Package plugin is Errtraq's Grafana data source: issues, events and per-issue event counts,
// queried as the signed-in Grafana user when Grafana forwards their token.
package plugin

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"time"

	"github.com/grafana/grafana-plugin-sdk-go/backend"
	"github.com/grafana/grafana-plugin-sdk-go/backend/instancemgmt"
	"github.com/grafana/grafana-plugin-sdk-go/data"

	"github.com/moriyoshi/errtraq/packages/grafana-datasource/pkg/errtraq"
)

// PluginID is the id in plugin.json.
const PluginID = "moriyoshi-errtraq-datasource"

const (
	// MaxIssues bounds one Issues query (pages of 100 through Errtraq's cursors).
	MaxIssues = 1000
	// MaxEvents is the most one Events query returns (Errtraq's events table serves 100).
	MaxEvents = 100
)

// Datasource is one configured data source.
type Datasource struct {
	settings Settings
	client   *errtraq.Client
}

var (
	_ backend.QueryDataHandler      = (*Datasource)(nil)
	_ backend.CheckHealthHandler    = (*Datasource)(nil)
	_ backend.CallResourceHandler   = (*Datasource)(nil)
	_ instancemgmt.InstanceDisposer = (*Datasource)(nil)
)

// NewDatasource is the instance factory Grafana calls when the data source's settings change.
func NewDatasource(_ context.Context, instance backend.DataSourceInstanceSettings) (instancemgmt.Instance, error) {
	settings, err := LoadSettings(instance)
	if err != nil {
		return nil, err
	}
	client, err := errtraq.New(settings.URL, &http.Client{Timeout: 30 * time.Second})
	if err != nil {
		return nil, err
	}
	return &Datasource{settings: settings, client: client}, nil
}

// Dispose releases nothing: the client holds no connection of its own.
func (d *Datasource) Dispose() {}

// Query is one panel query's JSON.
type Query struct {
	// QueryType: "issues", "events" or "eventCounts".
	QueryType string `json:"queryType"`
	// ProjectID is the numeric id of the one project the query reads.
	ProjectID string `json:"projectId"`
	// Query is Errtraq's query text: `is:` and free text for issues, the events filter grammar
	// (plus `issue:<id>`) for events, `issue:<id>` for one issue's counts.
	Query string `json:"query"`
	// Sort of issues: "date" (last seen, the default), "new" or "freq".
	Sort string `json:"sort"`
	// Limit of rows (issues up to 1000, events up to 100).
	Limit int `json:"limit"`
	// IgnoreTimeRange lists issues regardless of the panel's range (otherwise last seen in it).
	IgnoreTimeRange bool `json:"ignoreTimeRange"`
	// Fields of the events table.
	Fields []string `json:"fields"`
	// GroupBy of event counts: "issue" (the default) or "title".
	GroupBy string `json:"groupBy"`
	// Top is how many issues event counts draw (1 to 10, default 5).
	Top int `json:"top"`
}

// QueryData answers each query independently; a failing query does not fail the others.
func (d *Datasource) QueryData(ctx context.Context, req *backend.QueryDataRequest) (*backend.QueryDataResponse, error) {
	bearer := d.settings.Bearer(req.GetHTTPHeader)
	response := backend.NewQueryDataResponse()
	for _, q := range req.Queries {
		response.Responses[q.RefID] = d.query(ctx, bearer, q)
	}
	return response, nil
}

func (d *Datasource) query(ctx context.Context, bearer string, dq backend.DataQuery) backend.DataResponse {
	var q Query
	if err := json.Unmarshal(dq.JSON, &q); err != nil {
		return backend.ErrDataResponse(backend.StatusBadRequest, "the query is not valid JSON")
	}
	if dq.QueryType != "" && q.QueryType == "" {
		q.QueryType = dq.QueryType
	}
	if _, err := strconv.ParseUint(q.ProjectID, 10, 64); err != nil {
		return backend.ErrDataResponse(backend.StatusBadRequest, "choose a project")
	}
	var (
		frame *data.Frame
		err   error
	)
	switch q.QueryType {
	case "issues", "":
		frame, err = d.issues(ctx, bearer, q, dq.TimeRange)
	case "events":
		frame, err = d.events(ctx, bearer, q, dq.TimeRange)
	case "eventCounts":
		frame, err = d.eventCounts(ctx, bearer, q, dq.TimeRange, dq.Interval)
	default:
		return backend.ErrDataResponse(backend.StatusBadRequest, fmt.Sprintf("unknown query type %q", q.QueryType))
	}
	if err != nil {
		return errorResponse(err)
	}
	frame.RefID = dq.RefID
	return backend.DataResponse{Frames: data.Frames{frame}}
}

// badQuery is a query the plugin refuses before calling Errtraq.
type badQuery string

func (b badQuery) Error() string { return string(b) }

// errorResponse keeps Errtraq's own reason (a refused query says why) and marks who is at fault.
func errorResponse(err error) backend.DataResponse {
	var api *errtraq.APIError
	var bad badQuery
	switch {
	case errors.As(err, &bad):
		return backend.ErrDataResponse(backend.StatusBadRequest, err.Error())
	case errors.Is(err, errtraq.ErrNoCredential):
		return backend.ErrDataResponseWithSource(backend.StatusUnauthorized, backend.ErrorSourceDownstream, err.Error())
	case errors.As(err, &api) && api.Status == http.StatusUnauthorized:
		return backend.ErrDataResponseWithSource(backend.StatusUnauthorized, backend.ErrorSourceDownstream, err.Error())
	case errors.As(err, &api) && api.Status == http.StatusForbidden:
		return backend.ErrDataResponseWithSource(backend.StatusForbidden, backend.ErrorSourceDownstream, err.Error())
	case errors.As(err, &api) && api.Status < 500:
		return backend.ErrDataResponseWithSource(backend.StatusBadRequest, backend.ErrorSourceDownstream, err.Error())
	default:
		return backend.ErrDataResponseWithSource(backend.StatusBadGateway, backend.ErrorSourceDownstream, err.Error())
	}
}

const utcSecond = "2006-01-02T15:04:05Z"

func (d *Datasource) orgPath(suffix string) string {
	return "/api/0/organizations/" + url.PathEscape(d.settings.OrgSlug) + suffix
}

type issueJSON struct {
	ID        string `json:"id"`
	Title     string `json:"title"`
	Culprit   string `json:"culprit"`
	Level     string `json:"level"`
	Status    string `json:"status"`
	Count     string `json:"count"`
	FirstSeen string `json:"firstSeen"`
	LastSeen  string `json:"lastSeen"`
	Permalink string `json:"permalink"`
}

func (d *Datasource) issues(ctx context.Context, bearer string, q Query, tr backend.TimeRange) (*data.Frame, error) {
	limit := q.Limit
	if limit <= 0 {
		limit = 100
	}
	limit = min(limit, MaxIssues)
	params := url.Values{"project": {q.ProjectID}, "query": {q.Query}}
	switch q.Sort {
	case "", "date":
	case "new", "freq":
		params.Set("sort", q.Sort)
	default:
		return nil, badQuery(fmt.Sprintf("unknown issue sort %q (date, new or freq)", q.Sort))
	}
	if !q.IgnoreTimeRange {
		params.Set("start", tr.From.UTC().Format(utcSecond))
		params.Set("end", tr.To.UTC().Format(utcSecond))
	}
	var rows []issueJSON
	for cursor := ""; len(rows) < limit; {
		params.Set("limit", strconv.Itoa(min(100, limit-len(rows))))
		if cursor != "" {
			params.Set("cursor", cursor)
		}
		var page []issueJSON
		next, err := d.client.Get(ctx, d.orgPath("/issues/"), params, bearer, &page)
		if err != nil {
			return nil, err
		}
		rows = append(rows, page...)
		if next.Next == "" {
			break
		}
		cursor = next.Next
	}
	if len(rows) > limit {
		rows = rows[:limit]
	}
	frame := data.NewFrame("issues",
		data.NewField("id", nil, []string{}),
		data.NewField("title", nil, []string{}),
		data.NewField("culprit", nil, []string{}),
		data.NewField("level", nil, []string{}),
		data.NewField("status", nil, []string{}),
		data.NewField("count", nil, []int64{}),
		data.NewField("firstSeen", nil, []*time.Time{}),
		data.NewField("lastSeen", nil, []*time.Time{}),
		data.NewField("permalink", nil, []string{}),
	)
	for _, issue := range rows {
		count, _ := strconv.ParseInt(issue.Count, 10, 64)
		frame.AppendRow(issue.ID, issue.Title, issue.Culprit, issue.Level, issue.Status, count,
			parseTime(issue.FirstSeen), parseTime(issue.LastSeen), issue.Permalink)
	}
	frame.Meta = &data.FrameMeta{PreferredVisualization: data.VisTypeTable}
	return frame, nil
}

func parseTime(value string) *time.Time {
	t, err := time.Parse(time.RFC3339Nano, value)
	if err != nil {
		return nil
	}
	return &t
}

func (d *Datasource) events(ctx context.Context, bearer string, q Query, tr backend.TimeRange) (*data.Frame, error) {
	fields := q.Fields
	if len(fields) == 0 {
		fields = []string{"timestamp", "title", "level", "environment", "release", "issue", "id"}
	}
	limit := q.Limit
	if limit <= 0 || limit > MaxEvents {
		limit = MaxEvents
	}
	params := url.Values{
		"project":  {q.ProjectID},
		"query":    {q.Query},
		"start":    {tr.From.UTC().Format(utcSecond)},
		"end":      {tr.To.UTC().Format(utcSecond)},
		"per_page": {strconv.Itoa(limit)},
		"field":    fields,
	}
	var body struct {
		Data []map[string]any `json:"data"`
	}
	if _, err := d.client.Get(ctx, d.orgPath("/events/"), params, bearer, &body); err != nil {
		return nil, err
	}
	frame := data.NewFrame("events")
	for _, name := range fields {
		if name == "timestamp" {
			values := make([]*time.Time, 0, len(body.Data))
			for _, row := range body.Data {
				text, _ := row[name].(string)
				values = append(values, parseTime(text))
			}
			frame.Fields = append(frame.Fields, data.NewField(name, nil, values))
			continue
		}
		values := make([]*string, 0, len(body.Data))
		for _, row := range body.Data {
			switch v := row[name].(type) {
			case nil:
				values = append(values, nil)
			case string:
				values = append(values, &v)
			default:
				text := fmt.Sprint(v)
				values = append(values, &text)
			}
		}
		frame.Fields = append(frame.Fields, data.NewField(name, nil, values))
	}
	frame.Meta = &data.FrameMeta{PreferredVisualization: data.VisTypeTable}
	return frame, nil
}

type statsSeries struct {
	Data  [][]json.RawMessage `json:"data"`
	Order int                 `json:"order"`
}

// interval in Errtraq's syntax; Errtraq widens anything under an hour to an hour.
func interval(d time.Duration) string {
	if d < time.Hour {
		return "1h"
	}
	return strconv.Itoa(int(d.Round(time.Hour)/time.Hour)) + "h"
}

func (d *Datasource) eventCounts(ctx context.Context, bearer string, q Query, tr backend.TimeRange, step time.Duration) (*data.Frame, error) {
	params := url.Values{
		"project":  {q.ProjectID},
		"yAxis":    {"count()"},
		"start":    {tr.From.UTC().Format(time.RFC3339)},
		"end":      {tr.To.UTC().Format(time.RFC3339)},
		"interval": {interval(step)},
	}
	single := q.Query != ""
	if single {
		params.Set("query", q.Query)
	} else {
		group := q.GroupBy
		if group == "" {
			group = "issue"
		}
		if group != "issue" && group != "title" {
			return nil, badQuery("event counts are grouped by issue or title")
		}
		top := q.Top
		if top <= 0 {
			top = 5
		}
		if top > 10 {
			top = 10
		}
		params["field"] = []string{"count()", group}
		params.Set("topEvents", strconv.Itoa(top))
	}
	var raw map[string]json.RawMessage
	if _, err := d.client.Get(ctx, d.orgPath("/events-stats/"), params, bearer, &raw); err != nil {
		return nil, err
	}
	series := map[string]statsSeries{}
	if single {
		var one statsSeries
		if body, ok := raw["data"]; ok {
			if err := json.Unmarshal(body, &one.Data); err != nil {
				return nil, fmt.Errorf("Errtraq's event counts are not the expected shape: %w", err)
			}
		}
		series[q.Query] = one
	} else {
		for name, body := range raw {
			var s statsSeries
			if err := json.Unmarshal(body, &s); err != nil {
				return nil, fmt.Errorf("Errtraq's event counts are not the expected shape: %w", err)
			}
			series[name] = s
		}
	}
	names := make([]string, 0, len(series))
	for name := range series {
		names = append(names, name)
	}
	sort.Slice(names, func(i, j int) bool {
		a, b := series[names[i]], series[names[j]]
		if a.Order != b.Order {
			return a.Order < b.Order
		}
		return names[i] < names[j]
	})
	// A wide frame: one time field, one count field per issue, so thresholds and alert rules
	// see each issue as its own series. Errtraq puts every series on the same timestamps.
	frame := data.NewFrame("eventCounts")
	var times []time.Time
	for i, name := range names {
		points := series[name].Data
		counts := make([]int64, len(points))
		for j, point := range points {
			if len(point) < 2 {
				return nil, fmt.Errorf("Errtraq's event counts are not the expected shape")
			}
			var cells []struct {
				Count int64 `json:"count"`
			}
			var seconds int64
			if err := json.Unmarshal(point[0], &seconds); err != nil {
				return nil, fmt.Errorf("Errtraq's event counts are not the expected shape: %w", err)
			}
			if err := json.Unmarshal(point[1], &cells); err != nil || len(cells) == 0 {
				return nil, fmt.Errorf("Errtraq's event counts are not the expected shape")
			}
			counts[j] = cells[0].Count
			if i == 0 {
				times = append(times, time.Unix(seconds, 0).UTC())
			}
		}
		if i > 0 && len(counts) != len(times) {
			return nil, fmt.Errorf("Errtraq's event count series are not aligned")
		}
		if i == 0 {
			frame.Fields = append(frame.Fields, data.NewField("time", nil, times))
		}
		field := data.NewField("count", data.Labels{"issue": name}, counts)
		field.Config = &data.FieldConfig{DisplayNameFromDS: name}
		frame.Fields = append(frame.Fields, field)
	}
	frame.Meta = &data.FrameMeta{Type: data.FrameTypeTimeSeriesWide}
	return frame, nil
}

type whoami struct {
	Auth struct {
		Scopes []string `json:"scopes"`
	} `json:"auth"`
	User struct {
		ID    *string `json:"id"`
		Name  string  `json:"name"`
		Email string  `json:"email"`
	} `json:"user"`
	Errtraq struct {
		Principal struct {
			Kind         string `json:"kind"`
			Organization *struct {
				Slug string `json:"slug"`
			} `json:"organization"`
		} `json:"principal"`
	} `json:"errtraq"`
}

// CheckHealth ("Save & test") says who Errtraq takes the caller to be, in which organization.
func (d *Datasource) CheckHealth(ctx context.Context, req *backend.CheckHealthRequest) (*backend.CheckHealthResult, error) {
	var me whoami
	if _, err := d.client.Get(ctx, "/api/0/", nil, d.settings.Bearer(req.GetHTTPHeader), &me); err != nil {
		return &backend.CheckHealthResult{Status: backend.HealthStatusError, Message: err.Error()}, nil
	}
	org := ""
	if me.Errtraq.Principal.Organization != nil {
		org = me.Errtraq.Principal.Organization.Slug
	}
	if org != d.settings.OrgSlug {
		return &backend.CheckHealthResult{
			Status:  backend.HealthStatusError,
			Message: fmt.Sprintf("the token is for organization %q, not %q", org, d.settings.OrgSlug),
		}, nil
	}
	who := me.User.Name
	if who == "" {
		who = me.User.Email
	}
	if who == "" && me.User.ID != nil {
		who = *me.User.ID
	}
	return &backend.CheckHealthResult{
		Status: backend.HealthStatusOk,
		Message: fmt.Sprintf("Connected to Errtraq as %s (%s) in %s, scopes %v",
			who, me.Errtraq.Principal.Kind, org, me.Auth.Scopes),
	}, nil
}

type projectJSON struct {
	ID   string `json:"id"`
	Slug string `json:"slug"`
	Name string `json:"name"`
}

// CallResource serves the query editor: `projects` lists the organization's projects.
func (d *Datasource) CallResource(ctx context.Context, req *backend.CallResourceRequest, sender backend.CallResourceResponseSender) error {
	if req.Path != "projects" || req.Method != http.MethodGet {
		return sender.Send(&backend.CallResourceResponse{Status: http.StatusNotFound})
	}
	bearer := d.settings.Bearer(req.GetHTTPHeader)
	var all []projectJSON
	params := url.Values{"per_page": {"100"}}
	for pages := 0; pages < 10; pages++ {
		var page []projectJSON
		next, err := d.client.Get(ctx, d.orgPath("/projects/"), params, bearer, &page)
		if err != nil {
			body, _ := json.Marshal(map[string]string{"message": err.Error()})
			return sender.Send(&backend.CallResourceResponse{Status: http.StatusBadGateway, Body: body})
		}
		all = append(all, page...)
		if next.Next == "" {
			break
		}
		params.Set("cursor", next.Next)
	}
	body, err := json.Marshal(all)
	if err != nil {
		return err
	}
	return sender.Send(&backend.CallResourceResponse{
		Status:  http.StatusOK,
		Headers: map[string][]string{"Content-Type": {"application/json"}},
		Body:    body,
	})
}
