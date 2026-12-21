package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func sha256Hex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func setupTestGateway(t *testing.T, mode string, upstreamHandler http.Handler, jobTTL ...time.Duration) (*Gateway, string, string, string, string) {
	t.Helper()
	dir := t.TempDir()
	keysFile := filepath.Join(dir, "keys.json")
	stateFile := filepath.Join(dir, "state.json")
	accessLog := filepath.Join(dir, "access.ndjson")

	demoToken := "fc-demo-fe23ec3c07c83757"
	formalToken := "fc-test-formal-only"

	// P0-1 方案 A：demo 档位 crawl_jobs=0，formal 档位 crawl_jobs=1
	keys := []KeyConfig{
		{
			Name:      "demo",
			SHA256:    sha256Hex(demoToken),
			Tier:      "demo",
			PerHour:   20,
			Per5h:     600,
			SyncConc:  6,
			CrawlJobs: 0,
			Status:    "active",
		},
		{
			Name:      "formal",
			SHA256:    sha256Hex(formalToken),
			Tier:      "formal",
			PerHour:   0,
			Per5h:     0,
			SyncConc:  6,
			CrawlJobs: 1,
			Status:    "active",
		},
	}
	rawKeys, err := json.Marshal(keys)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(keysFile, rawKeys, 0o600); err != nil {
		t.Fatal(err)
	}

	var upURL string
	if upstreamHandler != nil {
		srv := httptest.NewServer(upstreamHandler)
		t.Cleanup(srv.Close)
		upURL = srv.URL
	} else {
		upURL = "http://127.0.0.1:1"
	}

	ttl := defaultJobTTL
	if len(jobTTL) > 0 && jobTTL[0] > 0 {
		ttl = jobTTL[0]
	}

	gw, err := NewGateway(Config{
		ListenAddr:   "127.0.0.1:0",
		UpstreamURL:  upURL,
		KeysFile:     keysFile,
		StateFile:    stateFile,
		AccessLog:    accessLog,
		Mode:         mode,
		SaveInterval: time.Hour,
		JobTTL:       ttl,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(gw.Close)
	return gw, demoToken, formalToken, keysFile, accessLog
}

func doReq(gw *Gateway, method, path, ip, token string, body any) *httptest.ResponseRecorder {
	var rdr io.Reader
	if body != nil {
		switch v := body.(type) {
		case string:
			rdr = strings.NewReader(v)
		default:
			b, _ := json.Marshal(v)
			rdr = bytes.NewReader(b)
		}
	}
	req := httptest.NewRequest(method, path, rdr)
	if ip != "" {
		req.Header.Set("X-Real-IP", ip)
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	gw.ServeHTTP(rec, req)
	return rec
}

func TestObserveModeP1Gates(t *testing.T) {
	var jobSeq atomic.Int32
	var blockedPathHits atomic.Int32
	up := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/v2/search" || r.URL.Path == "/v2/extract" {
			blockedPathHits.Add(1)
		}
		if r.URL.Path == "/v2/crawl" {
			if strings.Contains(r.Header.Get("Authorization"), "fc-demo-") {
				blockedPathHits.Add(1)
			}
			n := jobSeq.Add(1)
			_, _ = fmt.Fprintf(w, `{"success":true,"id":"job-%d"}`, n)
			return
		}
		_, _ = w.Write([]byte(`{"success":true,"data":{"markdown":"# ok"}}`))
	})

	gw, demoToken, formalToken, _, accessLog := setupTestGateway(t, modeObserve, up)

	hz := doReq(gw, http.MethodGet, "/healthz", "", "", nil)
	if hz.Code != 200 || !strings.Contains(hz.Body.String(), `"mode":"observe"`) {
		t.Fatalf("unexpected healthz: %d %s", hz.Code, hz.Body.String())
	}

	// observe 模式下能力门依然强制生效：demo /v2/crawl -> 403 DEMO_CRAWL_DISABLED，/v2/search & /v2/extract -> 501 CAPABILITY_DISABLED
	obsDemoCrawl := doReq(gw, http.MethodPost, "/v2/crawl", "203.0.113.9", demoToken, map[string]any{"url": "https://example.com"})
	if obsDemoCrawl.Code != 403 || !strings.Contains(obsDemoCrawl.Body.String(), `"DEMO_CRAWL_DISABLED"`) {
		t.Fatalf("observe demo crawl expected 403 DEMO_CRAWL_DISABLED, got %d %s", obsDemoCrawl.Code, obsDemoCrawl.Body.String())
	}
	obsSearch := doReq(gw, http.MethodPost, "/v2/search", "203.0.113.9", formalToken, map[string]any{"query": "x"})
	if obsSearch.Code != 501 || !strings.Contains(obsSearch.Body.String(), `"CAPABILITY_DISABLED"`) {
		t.Fatalf("observe search expected 501 CAPABILITY_DISABLED, got %d %s", obsSearch.Code, obsSearch.Body.String())
	}
	obsExtract := doReq(gw, http.MethodPost, "/v2/extract", "203.0.113.9", formalToken, map[string]any{"urls": []string{"https://example.com"}})
	if obsExtract.Code != 501 || !strings.Contains(obsExtract.Body.String(), `"CAPABILITY_DISABLED"`) {
		t.Fatalf("observe extract expected 501 CAPABILITY_DISABLED, got %d %s", obsExtract.Code, obsExtract.Body.String())
	}
	if blockedPathHits.Load() != 0 {
		t.Fatalf("capability gates leaked %d request(s) to upstream in observe mode", blockedPathHits.Load())
	}

	// 25 scrapes -> all 200, 5 would_block in NDJSON
	for i := 0; i < 25; i++ {
		rec := doReq(gw, http.MethodPost, "/v2/scrape", "203.0.113.10", demoToken, map[string]any{"url": "https://example.com"})
		if rec.Code != 200 {
			t.Fatalf("scrape #%d expected 200 in observe, got %d", i+1, rec.Code)
		}
	}

	// 3 formal crawls -> all 200 with id, 2 would_block_crawl_busy
	for i := 0; i < 3; i++ {
		rec := doReq(gw, http.MethodPost, "/v2/crawl", "203.0.113.11", formalToken, map[string]any{"url": "https://example.com"})
		if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"id":"job-`) {
			t.Fatalf("crawl #%d expected 200 with job id, got %d %s", i+1, rec.Code, rec.Body.String())
		}
	}

	logBytes, err := os.ReadFile(accessLog)
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(string(logBytes)), "\n")
	wouldBlockCount := 0
	wouldBlockCrawlBusy := 0
	for _, ln := range lines {
		var ev AccessLogEntry
		if err := json.Unmarshal([]byte(ln), &ev); err != nil {
			t.Fatalf("invalid ndjson line %q: %v", ln, err)
		}
		if ev.RequestID == "" {
			t.Fatalf("missing request_id in ndjson line: %s", ln)
		}
		if strings.Contains(ln, demoToken) || strings.Contains(ln, formalToken) {
			t.Fatalf("plaintext token leaked into ndjson log")
		}
		if ev.Event == "would_block" {
			wouldBlockCount++
		} else if ev.Event == "would_block_crawl_busy" {
			wouldBlockCrawlBusy++
		}
	}
	if wouldBlockCount != 5 || wouldBlockCrawlBusy != 2 {
		t.Fatalf("expected 5 would_block & 2 would_block_crawl_busy, got %d / %d", wouldBlockCount, wouldBlockCrawlBusy)
	}
}

func TestEnforceModeGatesCrawlOptionAAndBatchWarning(t *testing.T) {
	var lastCrawlBody map[string]any
	var lastBatchBody map[string]any
	pollStatus := "processing"

	up := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v2/scrape":
			_, _ = w.Write([]byte(`{"success":true,"data":{"markdown":"ok"}}`))
		case "/v2/crawl":
			raw, _ := io.ReadAll(r.Body)
			_ = json.Unmarshal(raw, &lastCrawlBody)
			_, _ = w.Write([]byte(`{"success":true,"id":"crawl-1"}`))
		case "/v2/batch/scrape":
			raw, _ := io.ReadAll(r.Body)
			_ = json.Unmarshal(raw, &lastBatchBody)
			_, _ = w.Write([]byte(`{"success":true,"id":"batch-1"}`))
		case "/v2/crawl/crawl-1":
			_, _ = fmt.Fprintf(w, `{"status":"%s"}`, pollStatus)
		default:
			_, _ = w.Write([]byte(`{"success":true}`))
		}
	})

	gw, demoToken, formalToken, keysFile, _ := setupTestGateway(t, modeEnforce, up)

	// P0-4: 缺少 X-Real-IP 返回 400（非 401/502）；非 JSON 返回 400；缺 url 返回 400
	noIP := doReq(gw, http.MethodPost, "/v2/scrape", "", demoToken, map[string]any{"url": "https://example.com"})
	if noIP.Code != 400 {
		t.Fatalf("expected 400 without X-Real-IP, got %d", noIP.Code)
	}
	badJSON := doReq(gw, http.MethodPost, "/v2/crawl", "198.51.100.1", formalToken, "not-json")
	if badJSON.Code != 400 {
		t.Fatalf("expected 400 for invalid JSON, got %d", badJSON.Code)
	}
	noURL := doReq(gw, http.MethodPost, "/v2/scrape", "198.51.100.1", formalToken, map[string]any{"formats": []string{"markdown"}})
	if noURL.Code != 400 {
		t.Fatalf("expected 400 for missing url, got %d", noURL.Code)
	}

	// P0-1 方案 A：demo key crawl_jobs=0 -> 403 DEMO_CRAWL_DISABLED，绝不占 crawl 槽
	demoCrawl := doReq(gw, http.MethodPost, "/v2/crawl", "198.51.100.2", demoToken, map[string]any{"url": "https://example.com"})
	if demoCrawl.Code != 403 || !strings.Contains(demoCrawl.Body.String(), `"DEMO_CRAWL_DISABLED"`) {
		t.Fatalf("demo crawl expected 403 DEMO_CRAWL_DISABLED, got %d %s", demoCrawl.Code, demoCrawl.Body.String())
	}
	searchRec := doReq(gw, http.MethodPost, "/v2/search", "198.51.100.2", demoToken, map[string]any{"query": "x"})
	if searchRec.Code != 501 || !strings.Contains(searchRec.Body.String(), `"CAPABILITY_DISABLED"`) {
		t.Fatalf("search expected 501 CAPABILITY_DISABLED, got %d %s", searchRec.Code, searchRec.Body.String())
	}

	// formal key 仍可正常提交 crawl 并改写参数
	crawl1 := doReq(gw, http.MethodPost, "/v2/crawl", "198.51.100.3", formalToken, map[string]any{
		"url":                   "https://example.com",
		"limit":                 1000,
		"maxDiscoveryDepth":     9,
		"maxConcurrency":        9,
		"ignoreQueryParameters": false,
	})
	if crawl1.Code != 200 || crawl1.Header().Get("X-GW-Limit") != "50" || crawl1.Header().Get("X-Request-Id") == "" {
		t.Fatalf("formal crawl expected 200 + X-GW-Limit=50 + X-Request-Id, got %d %v", crawl1.Code, crawl1.Header())
	}
	if lastCrawlBody["limit"] != float64(50) || lastCrawlBody["maxDiscoveryDepth"] != float64(3) || lastCrawlBody["maxConcurrency"] != float64(3) || lastCrawlBody["ignoreQueryParameters"] != true {
		t.Fatalf("unexpected crawl rewrite: %#v", lastCrawlBody)
	}

	// 第 2 个 formal crawl 遇到 CRAWL_BUSY
	crawl2 := doReq(gw, http.MethodPost, "/v2/crawl", "198.51.100.4", formalToken, map[string]any{"url": "https://example.com"})
	if crawl2.Code != 429 || !strings.Contains(crawl2.Body.String(), `"CRAWL_BUSY"`) {
		t.Fatalf("2nd crawl expected 429 CRAWL_BUSY, got %d %s", crawl2.Code, crawl2.Body.String())
	}

	// 轮询 failed 释放槽
	pollStatus = "failed"
	_ = doReq(gw, http.MethodGet, "/v2/crawl/crawl-1", "198.51.100.3", formalToken, nil)
	crawl3 := doReq(gw, http.MethodPost, "/v2/crawl", "198.51.100.3", formalToken, map[string]any{"url": "https://example.com"})
	if crawl3.Code != 200 {
		t.Fatalf("expected crawl unlocked after failed poll, got %d", crawl3.Code)
	}

	// P0-3: batch/scrape 截断到 10 条时必须显式返回 X-GW-Warning 与 JSON warning
	urls := make([]string, 15)
	for i := range urls {
		urls[i] = fmt.Sprintf("https://example.com/%d", i)
	}
	batchRec := doReq(gw, http.MethodPost, "/v2/batch/scrape", "198.51.100.5", demoToken, map[string]any{"urls": urls})
	if batchRec.Code != 200 || batchRec.Header().Get("X-GW-Warning") == "" || !strings.Contains(batchRec.Body.String(), `"warning"`) {
		t.Fatalf("expected explicit truncation warning on batch/scrape, got %d headers=%v body=%s", batchRec.Code, batchRec.Header(), batchRec.Body.String())
	}
	if len(lastBatchBody["urls"].([]any)) != 10 {
		t.Fatalf("expected batch urls truncated to 10, got %d", len(lastBatchBody["urls"].([]any)))
	}

	// P0-4: 坏 keys.json 重载失败时保留旧密钥；删除密钥后立即 401
	if err := os.WriteFile(keysFile, []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := gw.LoadKeys(); err == nil {
		t.Fatalf("expected LoadKeys error on corrupt json")
	}
	stillOK := doReq(gw, http.MethodPost, "/v2/scrape", "198.51.100.6", formalToken, map[string]any{"url": "https://example.com"})
	if stillOK.Code != 200 {
		t.Fatalf("expected old keys retained after bad reload, got %d", stillOK.Code)
	}
	if err := os.WriteFile(keysFile, []byte("[]"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := gw.LoadKeys(); err != nil {
		t.Fatal(err)
	}
	revoked := doReq(gw, http.MethodPost, "/v2/scrape", "198.51.100.6", formalToken, map[string]any{"url": "https://example.com"})
	if revoked.Code != 401 {
		t.Fatalf("expected 401 after key removal reload, got %d", revoked.Code)
	}
}

func TestUpstream502DistinctFromGateway503(t *testing.T) {
	// P0-2: keygw 存活但 Firecrawl 上游挂掉 -> 502 UPSTREAM_ERROR + requestId（不再与 503 GATEWAY_DEGRADED 混淆）
	gwDown, demoToken, _, _, _ := setupTestGateway(t, modeEnforce, nil)
	rec := doReq(gwDown, http.MethodPost, "/v2/scrape", "198.51.100.9", demoToken, map[string]any{"url": "https://example.com"})
	if rec.Code != 502 || !strings.Contains(rec.Body.String(), `"UPSTREAM_ERROR"`) || !strings.Contains(rec.Body.String(), `"requestId"`) || rec.Header().Get("X-Request-Id") == "" {
		t.Fatalf("expected 502 UPSTREAM_ERROR with requestId, got %d %s", rec.Code, rec.Body.String())
	}
}

func TestJobTTLExpiryPenetratesConcurrencyAndQuotaGuards(t *testing.T) {
	var upstreamHits atomic.Int32
	up := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/v2/crawl" {
			n := upstreamHits.Add(1)
			_, _ = fmt.Fprintf(w, `{"success":true,"id":"ttl-job-%d"}`, n)
			return
		}
		_, _ = w.Write([]byte(`{"status":"scraping"}`))
	})

	gw, demoToken, formalToken, _, _ := setupTestGateway(t, modeEnforce, up, 120*time.Millisecond)

	// 无 X-Real-IP / 非 JSON / 缺 url 不得扣减单位
	ipTest := "198.51.100.77"
	_ = doReq(gw, http.MethodPost, "/v2/scrape", "", demoToken, map[string]any{"url": "https://example.com"})
	_ = doReq(gw, http.MethodPost, "/v2/scrape", ipTest, demoToken, "not-json")
	_ = doReq(gw, http.MethodPost, "/v2/scrape", ipTest, demoToken, map[string]any{})
	for i := 0; i < 20; i++ {
		r := doReq(gw, http.MethodPost, "/v2/scrape", ipTest, demoToken, map[string]any{"url": "https://example.com"})
		if r.Code != 200 {
			t.Fatalf("expected scrape #%d 200 (invalid inputs must not consume units), got %d", i+1, r.Code)
		}
	}
	r21 := doReq(gw, http.MethodPost, "/v2/scrape", ipTest, demoToken, map[string]any{"url": "https://example.com"})
	if r21.Code != 429 || !strings.Contains(r21.Body.String(), `"RATE_1H"`) {
		t.Fatalf("21st scrape expected 429 RATE_1H, got %d %s", r21.Code, r21.Body.String())
	}

	// 轮询 31 次触发 POLL_TOO_FAST
	for i := 0; i < 30; i++ {
		p := doReq(gw, http.MethodGet, "/v2/crawl/ttl-job-1", "198.51.100.78", formalToken, nil)
		if p.Code != 200 {
			t.Fatalf("poll #%d expected 200, got %d", i+1, p.Code)
		}
	}
	p31 := doReq(gw, http.MethodGet, "/v2/crawl/ttl-job-1", "198.51.100.78", formalToken, nil)
	if p31.Code != 429 || !strings.Contains(p31.Body.String(), `"POLL_TOO_FAST"`) {
		t.Fatalf("31st poll expected 429 POLL_TOO_FAST, got %d %s", p31.Code, p31.Body.String())
	}

	// TTL 到期穿透测试：提交第 1 个 crawl 后不轮询，TTL 内第 2 次被拒，超过 TTL 后第 1 个仍 scraping 但第 3 次成功穿透
	c1 := doReq(gw, http.MethodPost, "/v2/crawl", "198.51.100.80", formalToken, map[string]any{"url": "https://example.com"})
	if c1.Code != 200 {
		t.Fatalf("crawl #1 expected 200, got %d", c1.Code)
	}
	c2 := doReq(gw, http.MethodPost, "/v2/crawl", "198.51.100.81", formalToken, map[string]any{"url": "https://example.com"})
	if c2.Code != 429 || !strings.Contains(c2.Body.String(), `"CRAWL_BUSY"`) || c2.Header().Get("Retry-After") == "" {
		t.Fatalf("concurrent crawl #2 expected 429 CRAWL_BUSY with Retry-After, got %d", c2.Code)
	}
	time.Sleep(150 * time.Millisecond)
	// 验证 job 1 在上游仍为 scraping（未轮询完结），但已超过 -job-ttl，因此第 3 个 crawl 可穿透并发槽
	c3 := doReq(gw, http.MethodPost, "/v2/crawl", "198.51.100.82", formalToken, map[string]any{"url": "https://example.com"})
	if c3.Code != 200 || upstreamHits.Load() != 2 {
		t.Fatalf("expected TTL expiry to release slot and penetrate concurrency (code=%d upstreamHits=%d)", c3.Code, upstreamHits.Load())
	}
}
