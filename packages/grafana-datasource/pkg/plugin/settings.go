package plugin

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strings"

	"github.com/grafana/grafana-plugin-sdk-go/backend"
)

// Settings of one data source: jsonData plus the decrypted secure fields.
type Settings struct {
	// URL is the Errtraq API origin.
	URL string `json:"url"`
	// OrgSlug is the organization every query reads.
	OrgSlug string `json:"orgSlug"`
	// OAuthPassThru is Grafana's own key ("Forward OAuth Identity"): Grafana then hands the
	// plugin the signed-in user's access token and ID token with each request.
	OAuthPassThru bool `json:"oauthPassThru"`
	// ForwardedToken says which forwarded token Errtraq trusts: "access" (the default) or "id".
	ForwardedToken string `json:"forwardedToken"`
	// APIToken (secure) is used when no user token is forwarded: alert rules, reports, public
	// dashboards, or a data source without forwarding.
	APIToken string `json:"-"`
}

var orgSlug = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$`)

// LoadSettings validates a data source's settings; the message says which setting is wrong.
func LoadSettings(instance backend.DataSourceInstanceSettings) (Settings, error) {
	var s Settings
	if len(instance.JSONData) > 0 {
		if err := json.Unmarshal(instance.JSONData, &s); err != nil {
			return Settings{}, fmt.Errorf("the data source settings are not valid JSON: %w", err)
		}
	}
	if s.URL == "" {
		s.URL = instance.URL
	}
	s.URL = strings.TrimSpace(s.URL)
	if s.URL == "" {
		return Settings{}, fmt.Errorf("set the Errtraq URL")
	}
	if !orgSlug.MatchString(s.OrgSlug) {
		return Settings{}, fmt.Errorf("set the organization slug")
	}
	switch s.ForwardedToken {
	case "":
		s.ForwardedToken = "access"
	case "access", "id":
	default:
		return Settings{}, fmt.Errorf("the forwarded token must be access or id")
	}
	s.APIToken = strings.TrimSpace(instance.DecryptedSecureJSONData["apiToken"])
	if !s.OAuthPassThru && s.APIToken == "" {
		return Settings{}, fmt.Errorf("set an API token, or turn on Forward OAuth Identity")
	}
	return s, nil
}

// Bearer picks the credential for one request: the forwarded user token when forwarding is on
// and Grafana sent one, else the API token, else none (the call then fails, saying why). A user's
// request never falls back silently to a token with other rights when forwarding is configured
// and the user's token is present but unusable: that is an empty answer here too.
func (s Settings) Bearer(header func(string) string) string {
	if !s.OAuthPassThru {
		return s.APIToken
	}
	access := strings.TrimSpace(header(backend.OAuthIdentityTokenHeaderName))
	id := strings.TrimSpace(header(backend.OAuthIdentityIDTokenHeaderName))
	if access == "" && id == "" {
		// No signed-in OAuth user (an alert rule, a report, a public dashboard).
		return s.APIToken
	}
	if s.ForwardedToken == "id" {
		return id
	}
	// "Bearer <token>"; any other scheme is not a token Errtraq can verify.
	if parts := strings.Fields(access); len(parts) == 2 && strings.EqualFold(parts[0], "bearer") {
		return parts[1]
	}
	return ""
}
