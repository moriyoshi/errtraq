// Package errtraq is the plugin's client for the Errtraq API (`/api/0/`): Bearer authentication,
// Errtraq's `{"detail": ...}` errors and `Link` paging.
package errtraq

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
)

// MaxBody bounds every response the plugin reads.
const MaxBody = 8 << 20

// Client calls one Errtraq API origin. It holds no credential: every call names its Bearer.
type Client struct {
	base string
	http *http.Client
	// UserAgent identifies the plugin and its version in Errtraq's logs.
	UserAgent string
}

// New returns a client for the API origin `base` (such as https://errtraq.example.com).
func New(base string, httpClient *http.Client) (*Client, error) {
	u, err := url.Parse(strings.TrimRight(base, "/"))
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" {
		return nil, fmt.Errorf("the Errtraq URL must be an http(s) origin, such as https://errtraq.example.com")
	}
	if u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return nil, fmt.Errorf("the Errtraq URL must not carry credentials, a query or a fragment")
	}
	if httpClient == nil {
		httpClient = &http.Client{Timeout: 30 * time.Second}
	}
	return &Client{base: u.String(), http: httpClient, UserAgent: "errtraq-grafana-datasource"}, nil
}

// APIError is an answer other than 2xx; Detail is Errtraq's own explanation when it sent one.
type APIError struct {
	Status int
	Detail string
}

func (e *APIError) Error() string {
	if e.Detail != "" {
		return fmt.Sprintf("Errtraq answered %d: %s", e.Status, e.Detail)
	}
	return fmt.Sprintf("Errtraq answered %d", e.Status)
}

// ErrNoCredential: neither a forwarded user token nor a configured API token.
var ErrNoCredential = errors.New("no credential for Errtraq: sign in to Grafana through the identity provider Errtraq trusts, or set an API token on the data source")

// Page is one answer and the cursor of the next page, if any.
type Page struct {
	Next string
}

var linkPart = regexp.MustCompile(`<([^>]*)>;\s*rel="next";\s*results="true";\s*cursor="([^"]*)"`)

// Get calls `path` with `query` as `bearer` and decodes the JSON answer into `out`.
func (c *Client) Get(ctx context.Context, path string, query url.Values, bearer string, out any) (Page, error) {
	if bearer == "" {
		return Page{}, ErrNoCredential
	}
	target := c.base + path
	if len(query) > 0 {
		target += "?" + query.Encode()
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return Page{}, err
	}
	req.Header.Set("Authorization", "Bearer "+bearer)
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", c.UserAgent)
	res, err := c.http.Do(req)
	if err != nil {
		return Page{}, fmt.Errorf("Errtraq could not be reached: %w", err)
	}
	defer res.Body.Close()
	body, err := io.ReadAll(io.LimitReader(res.Body, MaxBody+1))
	if err != nil {
		return Page{}, fmt.Errorf("reading Errtraq's answer: %w", err)
	}
	if len(body) > MaxBody {
		return Page{}, fmt.Errorf("Errtraq's answer is larger than %d bytes", MaxBody)
	}
	if res.StatusCode < 200 || res.StatusCode > 299 {
		var problem struct {
			Detail string `json:"detail"`
		}
		_ = json.Unmarshal(body, &problem)
		return Page{}, &APIError{Status: res.StatusCode, Detail: problem.Detail}
	}
	if err := json.Unmarshal(body, out); err != nil {
		return Page{}, fmt.Errorf("Errtraq's answer is not the expected JSON: %w", err)
	}
	page := Page{}
	if m := linkPart.FindStringSubmatch(res.Header.Get("Link")); m != nil && m[2] != "" {
		page.Next = m[2]
	}
	return page, nil
}
