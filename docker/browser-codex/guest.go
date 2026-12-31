// Built in the pinned codex-oauth-proxy source tree. The guest has no
// forwarded ports. Device challenges live only for this proxy process.
package main

import (
	"github.com/dvcrn/codex-oauth-proxy/internal/app"
	"github.com/dvcrn/codex-oauth-proxy/internal/auth"
	"github.com/dvcrn/codex-oauth-proxy/internal/credentials"
	"github.com/dvcrn/codex-oauth-proxy/internal/server"
	"github.com/rs/zerolog"
	"net/http"
	"os"
)

const path = "/root/.config/codex-oauth-proxy/auth.json"

// DeviceAuth serializes session access. Store completed logins in the
// same filesystem format used by the existing encrypted browser vault.
type guestStore struct{ session []byte }

func (s *guestStore) LoadDeviceAuthSession() ([]byte, error)  { return s.session, nil }
func (s *guestStore) SaveDeviceAuthSession(data []byte) error { s.session = data; return nil }
func (s *guestStore) StoreCredentials(access, refresh string, expires int64, account string) error {
	return credentials.InitFromOAuth(path, &credentials.OAuthCredentials{
		AccessToken: access, RefreshToken: refresh, ExpiresAt: expires, UserID: account,
	})
}
func (s *guestStore) CompleteDeviceAuth(access, refresh string, expires int64, account string) error {
	if err := s.StoreCredentials(access, refresh, expires, account); err != nil {
		return err
	}
	s.session = []byte(`{"status":"authenticated"}`)
	return nil
}

func main() {
	log := zerolog.Nop()
	fetcher := auth.NewOAuthFetcher(credentials.NewFSCredentialsFetcher(path), &log)
	proxy := app.NewServer(fetcher, log, server.WithDeviceAuth(&guestStore{}))
	mux := http.NewServeMux()
	for _, route := range []string{"/health", "/v1/models", "/v1/responses", "/admin/auth/start", "/admin/auth/status"} {
		mux.Handle(route, proxy)
	}
	if err := http.ListenAndServe("127.0.0.1:9879", mux); err != nil {
		os.Exit(1)
	}
}
