package main

import (
	"bytes"
	"container/list"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	modeObserve = "observe"
	modeEnforce = "enforce"

	window1hMs      int64 = 60 * 60 * 1000
	window5hMs      int64 = 5 * 60 * 60 * 1000
	window1mMs      int64 = 60 * 1000
	defaultJobTTL         = 30 * time.Minute
	idleEvictMs     int64 = 5 * 60 * 60 * 1000
	maxTrackedIPs         = 20000
	pollLimitPerMin       = 30

	maxCrawlLimit = 50
	maxCrawlDepth = 3
	maxCrawlConc  = 3
	maxBatchURLs  = 10
)

var (
	pollCrawlRe = regexp.MustCompile(`^/v2/crawl/([^/]+)$`)
	pollBatchRe = regexp.MustCompile(`^/v2/batch/scrape/([^/]+)$`)
)

type KeyConfig struct {
	Name      string `json:"name"`
	SHA256    string `json:"sha256"`
	Tier      string `json:"tier"`
	PerHour   int    `json:"per_hour"`
	Per5h     int    `json:"per_5h"`
	SyncConc  int    `json:"sync_conc"`
	CrawlJobs int    `json:"crawl_jobs"`
	ExpiresAt string `json:"expires_at"`
	Status    string `json:"status"`
}

type ChargeEvent struct {
	TsMs  int64 `json:"ts_ms"`
	Units int   `json:"units"`
}

type JobEntry struct {
	ID       string `json:"id"`
	Kind     string `json:"kind"` // "crawl" | "batch"
	IPKey    string `json:"ip_key"`
	KeySHA   string `json:"key_sha"`
	Units    int    `json:"units"`
	ExpireMs int64  `json:"expire_ms"`
}

type IPState struct {
	IPKey      string        `json:"ip_key"`
	HourEvents []ChargeEvent `json:"hour_events"`
	PollTimes  []int64       `json:"poll_times"`
	LastSeenMs int64         `json:"last_seen_ms"`
}

type PersistedState struct {
	SavedAtMs int64                    `json:"saved_at_ms"`
	IPs       map[string]*IPState      `json:"ips"`
	Global5h  map[string][]ChargeEvent `json:"global_5h"`
	Jobs      map[string]*JobEntry     `json:"jobs"`
}

type AccessLogEntry struct {
	Ts            string `json:"ts"`
	RequestID     string `json:"request_id"`
	IP            string `json:"ip"`
	Method        string `json:"method"`
	Path          string `json:"path"`
	Status        int    `json:"status"`
	Tier          string `json:"tier"`
	KeyName       string `json:"key_name"`
	Units         int    `json:"units"`
	Consumed      int    `json:"consumed"`
	RemainingHour int    `json:"remaining_hour"`
	Remaining5h   int    `json:"remaining_5h"`
	Event         string `json:"event"`
	Code          string `json:"code,omitempty"`
	Ms            int64  `json:"ms"`
}

type Config struct {
	ListenAddr   string
	UpstreamURL  string
	KeysFile     string
	StateFile    string
	AccessLog    string
	Mode         string
	SaveInterval time.Duration
	JobTTL       time.Duration
}

type Gateway struct {
	cfg        Config
	startTime  time.Time
	startUnix  int64
	proxy      *httputil.ReverseProxy
	logMu      sync.Mutex
	logFile    *os.File
	keysMu     sync.RWMutex
	keys       map[string]KeyConfig
	mu         sync.Mutex
	ips        map[string]*IPState
	lruList    *list.List
	lruIndex   map[string]*list.Element
	global5h   map[string][]ChargeEvent
	syncInUse  int
	ipSyncUse  map[string]int
	jobs       map[string]*JobEntry
	activeJobs map[string]int // "crawl" / "batch"
}

type reqContextKey struct{}

type reqMeta struct {
	requestID      string
	ipKey          string
	keyCfg         KeyConfig
	kind           string
	units          int
	consumed       int
	remHour        int
	rem5h          int
	limitHdr       string
	warningMsg     string
	isSync         bool
	isAsyncNew     string // "crawl" | "batch"
	isPoll         string // "crawl" | "batch"
	pollJobID      string
	startAt        time.Time
	wouldBlock     string
	blockCode      string
	recorded       bool
}

func newRequestID() string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return "gw-" + hex.EncodeToString(b[:])
}

func NewGateway(cfg Config) (*Gateway, error) {
	u, err := url.Parse(cfg.UpstreamURL)
	if err != nil {
		return nil, fmt.Errorf("invalid upstream url: %w", err)
	}

	if cfg.JobTTL <= 0 {
		cfg.JobTTL = defaultJobTTL
	}

	now := time.Now()
	gw := &Gateway{
		cfg:        cfg,
		startTime:  now,
		startUnix:  now.UnixMilli(),
		keys:       make(map[string]KeyConfig),
		ips:        make(map[string]*IPState),
		lruList:    list.New(),
		lruIndex:   make(map[string]*list.Element),
		global5h:   make(map[string][]ChargeEvent),
		ipSyncUse:  make(map[string]int),
		jobs:       make(map[string]*JobEntry),
		activeJobs: make(map[string]int),
	}

	if err := gw.LoadKeys(); err != nil {
		return nil, err
	}
	gw.loadState()

	if cfg.AccessLog != "" {
		if err := os.MkdirAll(filepath.Dir(cfg.AccessLog), 0o750); err != nil {
			return nil, fmt.Errorf("mkdir access log dir: %w", err)
		}
		f, err := os.OpenFile(cfg.AccessLog, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o640)
		if err != nil {
			return nil, fmt.Errorf("open access log: %w", err)
		}
		gw.logFile = f
	}

	rp := httputil.NewSingleHostReverseProxy(u)
	origDirector := rp.Director
	rp.Director = func(r *http.Request) {
		origDirector(r)
		r.Host = u.Host
	}
	rp.ModifyResponse = gw.modifyUpstreamResponse
	rp.ErrorHandler = gw.handleProxyError
	gw.proxy = rp

	return gw, nil
}

func (g *Gateway) Close() {
	g.SaveState()
	g.logMu.Lock()
	defer g.logMu.Unlock()
	if g.logFile != nil {
		_ = g.logFile.Close()
		g.logFile = nil
	}
}

func (g *Gateway) nowMs() int64 {
	return g.startUnix + time.Since(g.startTime).Milliseconds()
}

func (g *Gateway) LoadKeys() error {
	raw, err := os.ReadFile(g.cfg.KeysFile)
	if err != nil {
		return fmt.Errorf("read keys file %s: %w", g.cfg.KeysFile, err)
	}
	var listCfg []KeyConfig
	if err := json.Unmarshal(raw, &listCfg); err != nil {
		return fmt.Errorf("parse keys json: %w", err)
	}
	next := make(map[string]KeyConfig, len(listCfg))
	for _, item := range listCfg {
		sha := strings.ToLower(strings.TrimSpace(item.SHA256))
		if len(sha) != 64 {
			return fmt.Errorf("invalid sha256 length for key %q", item.Name)
		}
		item.SHA256 = sha
		next[sha] = item
	}
	g.keysMu.Lock()
	g.keys = next
	g.keysMu.Unlock()
	return nil
}

func (g *Gateway) lookupKey(authHeader string) (KeyConfig, bool) {
	if !strings.HasPrefix(authHeader, "Bearer ") {
		return KeyConfig{}, false
	}
	rawToken := strings.TrimSpace(strings.TrimPrefix(authHeader, "Bearer "))
	if rawToken == "" {
		return KeyConfig{}, false
	}
	sum := sha256.Sum256([]byte(rawToken))
	hexSum := hex.EncodeToString(sum[:])

	g.keysMu.RLock()
	cfg, ok := g.keys[hexSum]
	g.keysMu.RUnlock()
	if !ok {
		return KeyConfig{}, false
	}
	if cfg.Status != "" && cfg.Status != "active" {
		return KeyConfig{}, false
	}
	if cfg.ExpiresAt != "" {
		exp, err := time.Parse(time.RFC3339, cfg.ExpiresAt)
		if err != nil || time.Now().After(exp) {
			return KeyConfig{}, false
		}
	}
	return cfg, true
}

func normalizeClientIP(raw string) (string, bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", false
	}
	addr, err := netip.ParseAddr(raw)
	if err != nil {
		return "", false
	}
	addr = addr.Unmap()
	if addr.Is4() {
		return addr.String(), true
	}
	return netip.PrefixFrom(addr, 64).Masked().String(), true
}

func (g *Gateway) getOrCreateIPStateLocked(ipKey string, nowMs int64) *IPState {
	if st, ok := g.ips[ipKey]; ok {
		st.LastSeenMs = nowMs
		if el, ok := g.lruIndex[ipKey]; ok {
			g.lruList.MoveToFront(el)
		}
		return st
	}
	for len(g.ips) >= maxTrackedIPs {
		tail := g.lruList.Back()
		if tail == nil {
			break
		}
		evictKey := tail.Value.(string)
		g.lruList.Remove(tail)
		delete(g.lruIndex, evictKey)
		delete(g.ips, evictKey)
	}
	st := &IPState{IPKey: ipKey, LastSeenMs: nowMs}
	g.ips[ipKey] = st
	g.lruIndex[ipKey] = g.lruList.PushFront(ipKey)
	return st
}

func pruneEvents(events []ChargeEvent, cutoff int64) ([]ChargeEvent, int) {
	out := events[:0]
	sum := 0
	for _, ev := range events {
		if ev.TsMs > cutoff {
			out = append(out, ev)
			sum += ev.Units
		}
	}
	return out, sum
}

func pruneTimes(times []int64, cutoff int64) []int64 {
	out := times[:0]
	for _, ts := range times {
		if ts > cutoff {
			out = append(out, ts)
		}
	}
	return out
}

func retryAfterFromEvents(events []ChargeEvent, limit, need int, windowMs, nowMs int64) int {
	if limit <= 0 {
		return 1
	}
	total := 0
	for _, ev := range events {
		total += ev.Units
	}
	excess := total + need - limit
	if excess <= 0 {
		return 1
	}
	freed := 0
	for _, ev := range events {
		freed += ev.Units
		if freed >= excess {
			waitMs := (ev.TsMs + windowMs) - nowMs
			sec := int((waitMs + 999) / 1000)
			if sec < 1 {
				sec = 1
			}
			return sec
		}
	}
	return int(windowMs / 1000)
}

func (g *Gateway) cleanupLocked(nowMs int64) {
	for id, job := range g.jobs {
		if nowMs >= job.ExpireMs {
			delete(g.jobs, id)
			if g.activeJobs[job.Kind] > 0 {
				g.activeJobs[job.Kind]--
			}
		}
	}
	for ipKey, st := range g.ips {
		if nowMs-st.LastSeenMs > idleEvictMs && g.ipSyncUse[ipKey] == 0 {
			delete(g.ips, ipKey)
			if el, ok := g.lruIndex[ipKey]; ok {
				g.lruList.Remove(el)
				delete(g.lruIndex, ipKey)
			}
		}
	}
	cutoff5h := nowMs - window5hMs
	for keySha, evs := range g.global5h {
		pruned, _ := pruneEvents(evs, cutoff5h)
		if len(pruned) == 0 {
			delete(g.global5h, keySha)
		} else {
			g.global5h[keySha] = pruned
		}
	}
}

func (g *Gateway) loadState() {
	if g.cfg.StateFile == "" {
		return
	}
	raw, err := os.ReadFile(g.cfg.StateFile)
	if err != nil {
		return
	}
	var ps PersistedState
	if err := json.Unmarshal(raw, &ps); err != nil {
		log.Printf("warn: ignore corrupt state file %s: %v", g.cfg.StateFile, err)
		return
	}
	nowMs := g.nowMs()
	g.mu.Lock()
	defer g.mu.Unlock()
	for ipKey, st := range ps.IPs {
		if st == nil || nowMs-st.LastSeenMs > idleEvictMs {
			continue
		}
		st.HourEvents, _ = pruneEvents(st.HourEvents, nowMs-window1hMs)
		st.PollTimes = pruneTimes(st.PollTimes, nowMs-window1mMs)
		g.ips[ipKey] = st
		g.lruIndex[ipKey] = g.lruList.PushBack(ipKey)
	}
	for k, evs := range ps.Global5h {
		pruned, _ := pruneEvents(evs, nowMs-window5hMs)
		if len(pruned) > 0 {
			g.global5h[k] = pruned
		}
	}
	for id, job := range ps.Jobs {
		if job != nil && nowMs < job.ExpireMs {
			g.jobs[id] = job
			g.activeJobs[job.Kind]++
		}
	}
}

func (g *Gateway) SaveState() {
	if g.cfg.StateFile == "" {
		return
	}
	nowMs := g.nowMs()
	g.mu.Lock()
	g.cleanupLocked(nowMs)
	ps := PersistedState{
		SavedAtMs: nowMs,
		IPs:       make(map[string]*IPState, len(g.ips)),
		Global5h:  make(map[string][]ChargeEvent, len(g.global5h)),
		Jobs:      make(map[string]*JobEntry, len(g.jobs)),
	}
	for k, v := range g.ips {
		cp := *v
		cp.HourEvents = append([]ChargeEvent(nil), v.HourEvents...)
		cp.PollTimes = append([]int64(nil), v.PollTimes...)
		ps.IPs[k] = &cp
	}
	for k, v := range g.global5h {
		ps.Global5h[k] = append([]ChargeEvent(nil), v...)
	}
	for k, v := range g.jobs {
		cp := *v
		ps.Jobs[k] = &cp
	}
	g.mu.Unlock()

	data, err := json.Marshal(ps)
	if err != nil {
		return
	}
	dir := filepath.Dir(g.cfg.StateFile)
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return
	}
	var rnd [6]byte
	_, _ = rand.Read(rnd[:])
	tmp := filepath.Join(dir, fmt.Sprintf(".state-%d-%s.tmp", os.Getpid(), hex.EncodeToString(rnd[:])))
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return
	}
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return
	}
	_ = f.Close()
	_ = os.Rename(tmp, g.cfg.StateFile)
}

func (g *Gateway) StartBackground(stop <-chan struct{}) {
	interval := g.cfg.SaveInterval
	if interval <= 0 {
		interval = 30 * time.Second
	}
	ticker := time.NewTicker(interval)
	go func() {
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				g.SaveState()
			case <-stop:
				g.SaveState()
				return
			}
		}
	}()
}

func (g *Gateway) writeAccessLog(entry AccessLogEntry) {
	line, err := json.Marshal(entry)
	if err != nil {
		return
	}
	g.logMu.Lock()
	defer g.logMu.Unlock()
	if g.logFile != nil {
		_, _ = g.logFile.Write(append(line, '\n'))
	}
	log.Println(string(line))
}

func writeJSONError(w http.ResponseWriter, status int, code, message, reqID string, retryAfter int, meta *reqMeta, mode string) {
	if meta != nil {
		setGWHeaders(w.Header(), mode, meta)
	} else if reqID != "" {
		w.Header().Set("X-Request-Id", reqID)
	}
	if retryAfter > 0 {
		w.Header().Set("Retry-After", strconv.Itoa(retryAfter))
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	body := map[string]any{
		"success": false,
		"error":   message,
		"code":    code,
	}
	if reqID != "" {
		body["requestId"] = reqID
	}
	_ = json.NewEncoder(w).Encode(body)
}

func setGWHeaders(h http.Header, mode string, meta *reqMeta) {
	if meta.requestID != "" {
		h.Set("X-Request-Id", meta.requestID)
	}
	h.Set("X-GW-Mode", mode)
	h.Set("X-GW-Units", strconv.Itoa(meta.units))
	h.Set("X-GW-Units-Consumed", strconv.Itoa(meta.consumed))
	h.Set("X-GW-Remaining-Hour", strconv.Itoa(maxInt(0, meta.remHour)))
	h.Set("X-GW-Remaining-5h", strconv.Itoa(maxInt(0, meta.rem5h)))
	if meta.limitHdr != "" {
		h.Set("X-GW-Limit", meta.limitHdr)
	}
	if meta.warningMsg != "" {
		h.Set("X-GW-Warning", meta.warningMsg)
	}
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}

func validateAndRewriteBody(kind string, body []byte) ([]byte, string, error) {
	if len(bytes.TrimSpace(body)) == 0 {
		return nil, "", errors.New("请求体不能为空")
	}
	var obj map[string]any
	if err := json.Unmarshal(body, &obj); err != nil || obj == nil {
		return nil, "", errors.New("请求体必须是合法 JSON 对象")
	}

	switch kind {
	case "scrape", "map":
		u, _ := obj["url"].(string)
		if strings.TrimSpace(u) == "" {
			return nil, "", errors.New("缺少必填字段 url")
		}
		return body, "", nil
	case "crawl":
		u, _ := obj["url"].(string)
		if strings.TrimSpace(u) == "" {
			return nil, "", errors.New("缺少必填字段 url")
		}
		if v, ok := asInt(obj["limit"]); !ok || v <= 0 || v > maxCrawlLimit {
			obj["limit"] = maxCrawlLimit
		}
		if v, ok := asInt(obj["maxDiscoveryDepth"]); !ok || v <= 0 || v > maxCrawlDepth {
			obj["maxDiscoveryDepth"] = maxCrawlDepth
		}
		if v, ok := asInt(obj["maxConcurrency"]); !ok || v <= 0 || v > maxCrawlConc {
			obj["maxConcurrency"] = maxCrawlConc
		}
		obj["ignoreQueryParameters"] = true
		out, err := json.Marshal(obj)
		return out, "", err
	case "batch":
		rawURLs, ok := obj["urls"].([]any)
		if !ok || len(rawURLs) == 0 {
			return nil, "", errors.New("urls 必须为非空数组")
		}
		warn := ""
		if len(rawURLs) > maxBatchURLs {
			origLen := len(rawURLs)
			obj["urls"] = rawURLs[:maxBatchURLs]
			warn = fmt.Sprintf("urls exceeded max %d and was truncated from %d to %d", maxBatchURLs, origLen, maxBatchURLs)
		}
		out, err := json.Marshal(obj)
		return out, warn, err
	default:
		return body, "", nil
	}
}

func asInt(v any) (int, bool) {
	switch n := v.(type) {
	case float64:
		return int(n), true
	case int:
		return n, true
	case json.Number:
		iv, err := n.Int64()
		return int(iv), err == nil
	default:
		return 0, false
	}
}

func (g *Gateway) refundUnits(ipKey, keySha string, units int) {
	if units <= 0 {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if st, ok := g.ips[ipKey]; ok && len(st.HourEvents) > 0 {
		rem := units
		for i := len(st.HourEvents) - 1; i >= 0 && rem > 0; i-- {
			take := minInt(st.HourEvents[i].Units, rem)
			st.HourEvents[i].Units -= take
			rem -= take
			if st.HourEvents[i].Units <= 0 {
				st.HourEvents = append(st.HourEvents[:i], st.HourEvents[i+1:]...)
			}
		}
	}
	if evs, ok := g.global5h[keySha]; ok && len(evs) > 0 {
		rem := units
		for i := len(evs) - 1; i >= 0 && rem > 0; i-- {
			take := minInt(evs[i].Units, rem)
			evs[i].Units -= take
			rem -= take
			if evs[i].Units <= 0 {
				evs = append(evs[:i], evs[i+1:]...)
			}
		}
		g.global5h[keySha] = evs
	}
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}

func (g *Gateway) modifyUpstreamResponse(resp *http.Response) error {
	meta, _ := resp.Request.Context().Value(reqContextKey{}).(*reqMeta)
	if meta == nil {
		return nil
	}
	setGWHeaders(resp.Header, g.cfg.Mode, meta)

	// 处理异步任务提交响应（提取 jobId、注入 batch 截断 warning、失败退款）
	if meta.isAsyncNew != "" {
		raw, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		_ = resp.Body.Close()
		outBytes := raw
		if err == nil {
			var parsedMap map[string]any
			if json.Unmarshal(raw, &parsedMap) == nil && parsedMap != nil {
				success, _ := parsedMap["success"].(bool)
				jobID, _ := parsedMap["id"].(string)
				if resp.StatusCode >= 400 || !success || jobID == "" {
					g.mu.Lock()
					if g.activeJobs[meta.isAsyncNew] > 0 {
						g.activeJobs[meta.isAsyncNew]--
					}
					g.mu.Unlock()
					if meta.consumed > 0 {
						g.refundUnits(meta.ipKey, meta.keyCfg.SHA256, meta.consumed)
						meta.consumed = 0
						setGWHeaders(resp.Header, g.cfg.Mode, meta)
					}
				} else {
					g.mu.Lock()
					g.jobs[jobID] = &JobEntry{
						ID:       jobID,
						Kind:     meta.isAsyncNew,
						IPKey:    meta.ipKey,
						KeySHA:   meta.keyCfg.SHA256,
						Units:    meta.consumed,
						ExpireMs: g.nowMs() + g.cfg.JobTTL.Milliseconds(),
					}
					g.mu.Unlock()
					if meta.warningMsg != "" {
						parsedMap["warning"] = meta.warningMsg
						if patched, mErr := json.Marshal(parsedMap); mErr == nil {
							outBytes = patched
						}
					}
				}
			}
		}
		resp.Body = io.NopCloser(bytes.NewReader(outBytes))
		resp.ContentLength = int64(len(outBytes))
		resp.Header.Set("Content-Length", strconv.Itoa(len(outBytes)))
	}

	// 处理异步轮询响应（completed 释放；failed/cancelled 释放并退款）
	if meta.isPoll != "" && resp.StatusCode == http.StatusOK && strings.Contains(resp.Header.Get("Content-Type"), "application/json") {
		raw, err := io.ReadAll(io.LimitReader(resp.Body, 16<<20))
		_ = resp.Body.Close()
		resp.Body = io.NopCloser(bytes.NewReader(raw))
		resp.ContentLength = int64(len(raw))
		resp.Header.Set("Content-Length", strconv.Itoa(len(raw)))
		if err == nil {
			var poll struct {
				Status string `json:"status"`
			}
			if json.Unmarshal(raw, &poll) == nil {
				st := strings.ToLower(poll.Status)
				if st == "completed" || st == "failed" || st == "cancelled" {
					g.mu.Lock()
					job, ok := g.jobs[meta.pollJobID]
					if ok {
						delete(g.jobs, meta.pollJobID)
						if g.activeJobs[job.Kind] > 0 {
							g.activeJobs[job.Kind]--
						}
					}
					g.mu.Unlock()
					if ok && (st == "failed" || st == "cancelled") && job.Units > 0 {
						g.refundUnits(job.IPKey, job.KeySHA, job.Units)
					}
				}
			}
		}
	}

	eventName := "allow"
	if meta.wouldBlock != "" {
		eventName = meta.wouldBlock
	}
	g.writeAccessLog(AccessLogEntry{
		Ts:            time.Now().UTC().Format(time.RFC3339Nano),
		RequestID:     meta.requestID,
		IP:            meta.ipKey,
		Method:        resp.Request.Method,
		Path:          resp.Request.URL.Path,
		Status:        resp.StatusCode,
		Tier:          meta.keyCfg.Tier,
		KeyName:       meta.keyCfg.Name,
		Units:         meta.units,
		Consumed:      meta.consumed,
		RemainingHour: maxInt(0, meta.remHour),
		Remaining5h:   maxInt(0, meta.rem5h),
		Event:         eventName,
		Code:          meta.blockCode,
		Ms:            time.Since(meta.startAt).Milliseconds(),
	})
	meta.recorded = true
	return nil
}

// P0-2: keygw 存活但 Firecrawl 上游失败时返回 502 UPSTREAM_ERROR（与 keygw 进程失联的 503 GATEWAY_DEGRADED 严格区分）
func (g *Gateway) handleProxyError(w http.ResponseWriter, r *http.Request, _ error) {
	meta, _ := r.Context().Value(reqContextKey{}).(*reqMeta)
	reqID := ""
	if meta != nil {
		reqID = meta.requestID
		if meta.isAsyncNew != "" {
			g.mu.Lock()
			if g.activeJobs[meta.isAsyncNew] > 0 {
				g.activeJobs[meta.isAsyncNew]--
			}
			g.mu.Unlock()
		}
		if meta.consumed > 0 {
			g.refundUnits(meta.ipKey, meta.keyCfg.SHA256, meta.consumed)
			meta.consumed = 0
		}
	}
	writeJSONError(w, http.StatusBadGateway, "UPSTREAM_ERROR", "后端抓取服务暂不可达，请稍后重试", reqID, 3, meta, g.cfg.Mode)
	if meta != nil && !meta.recorded {
		g.writeAccessLog(AccessLogEntry{
			Ts:            time.Now().UTC().Format(time.RFC3339Nano),
			RequestID:     reqID,
			IP:            meta.ipKey,
			Method:        r.Method,
			Path:          r.URL.Path,
			Status:        http.StatusBadGateway,
			Tier:          meta.keyCfg.Tier,
			KeyName:       meta.keyCfg.Name,
			Units:         meta.units,
			Consumed:      0,
			RemainingHour: maxInt(0, meta.remHour),
			Remaining5h:   maxInt(0, meta.rem5h),
			Event:         "error",
			Code:          "UPSTREAM_ERROR",
			Ms:            time.Since(meta.startAt).Milliseconds(),
		})
		meta.recorded = true
	}
}

func (g *Gateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	reqID := strings.TrimSpace(r.Header.Get("X-Request-Id"))
	if reqID == "" {
		reqID = newRequestID()
		r.Header.Set("X-Request-Id", reqID)
	}

	if r.Method == http.MethodGet && r.URL.Path == "/healthz" {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]string{"status": "ok", "mode": g.cfg.Mode})
		return
	}

	// P0-4: 缺少或无效 X-Real-IP 直接返回 400（防直连绕过 Nginx 伪造）
	ipKey, ipOK := normalizeClientIP(r.Header.Get("X-Real-IP"))
	if !ipOK {
		writeJSONError(w, http.StatusBadRequest, "BAD_REQUEST", "缺少可信客户端 IP", reqID, 0, nil, g.cfg.Mode)
		return
	}

	keyCfg, keyOK := g.lookupKey(r.Header.Get("Authorization"))
	if !keyOK {
		writeJSONError(w, http.StatusUnauthorized, "UNAUTHORIZED", "API Key 无效或已过期", reqID, 0, nil, g.cfg.Mode)
		return
	}

	meta := &reqMeta{
		requestID: reqID,
		ipKey:     ipKey,
		keyCfg:    keyCfg,
		startAt:   time.Now(),
	}

	path := r.URL.Path
	switch {
	case r.Method == http.MethodPost && path == "/v2/scrape":
		meta.kind = "scrape"
		meta.units = 1
		meta.isSync = true
	case r.Method == http.MethodPost && path == "/v2/search":
		meta.kind = "search"
		meta.units = 1
	case r.Method == http.MethodPost && path == "/v2/map":
		meta.kind = "map"
		meta.units = 1
		meta.isSync = true
	case r.Method == http.MethodPost && path == "/v2/extract":
		meta.kind = "extract"
		meta.units = 1
	case r.Method == http.MethodPost && path == "/v2/crawl":
		meta.kind = "crawl"
		meta.units = 5
		meta.isAsyncNew = "crawl"
		meta.limitHdr = strconv.Itoa(maxCrawlLimit)
	case r.Method == http.MethodPost && path == "/v2/batch/scrape":
		meta.kind = "batch"
		meta.units = 3
		meta.isAsyncNew = "batch"
		meta.limitHdr = strconv.Itoa(maxBatchURLs)
	case r.Method == http.MethodGet && pollCrawlRe.MatchString(path):
		meta.kind = "poll_crawl"
		meta.isPoll = "crawl"
		meta.pollJobID = pollCrawlRe.FindStringSubmatch(path)[1]
	case r.Method == http.MethodGet && pollBatchRe.MatchString(path):
		meta.kind = "poll_batch"
		meta.isPoll = "batch"
		meta.pollJobID = pollBatchRe.FindStringSubmatch(path)[1]
	default:
		meta.kind = "other"
	}

	// 未启用能力：/v2/search & /v2/extract -> 501 CAPABILITY_DISABLED，计 0 单位（observe/enforce 均强制拦截）
	if meta.kind == "search" || meta.kind == "extract" {
		g.mu.Lock()
		nowMs := g.nowMs()
		g.cleanupLocked(nowMs)
		st := g.getOrCreateIPStateLocked(ipKey, nowMs)
		var used1h, used5h int
		st.HourEvents, used1h = pruneEvents(st.HourEvents, nowMs-window1hMs)
		g.global5h[keyCfg.SHA256], used5h = pruneEvents(g.global5h[keyCfg.SHA256], nowMs-window5hMs)
		if keyCfg.PerHour > 0 {
			meta.remHour = keyCfg.PerHour - used1h
		}
		if keyCfg.Per5h > 0 {
			meta.rem5h = keyCfg.Per5h - used5h
		}
		g.mu.Unlock()

		writeJSONError(w, http.StatusNotImplemented, "CAPABILITY_DISABLED", "该能力未启用，不消耗配额", reqID, 0, meta, g.cfg.Mode)
		g.writeAccessLog(AccessLogEntry{
			Ts: time.Now().UTC().Format(time.RFC3339Nano), RequestID: reqID, IP: ipKey, Method: r.Method, Path: path,
			Status: http.StatusNotImplemented, Tier: keyCfg.Tier, KeyName: keyCfg.Name,
			Units: meta.units, Consumed: 0, RemainingHour: maxInt(0, meta.remHour), Remaining5h: maxInt(0, meta.rem5h),
			Event: "block", Code: "CAPABILITY_DISABLED", Ms: time.Since(meta.startAt).Milliseconds(),
		})
		return
	}

	// P0-1 方案 A：crawl_jobs <= 0（如 demo 档）禁止提交 /v2/crawl，直接 403 DEMO_CRAWL_DISABLED（observe/enforce 均强制拦截）
	if meta.isAsyncNew == "crawl" && keyCfg.CrawlJobs <= 0 {
		g.mu.Lock()
		nowMs := g.nowMs()
		g.cleanupLocked(nowMs)
		st := g.getOrCreateIPStateLocked(ipKey, nowMs)
		var used1h, used5h int
		st.HourEvents, used1h = pruneEvents(st.HourEvents, nowMs-window1hMs)
		g.global5h[keyCfg.SHA256], used5h = pruneEvents(g.global5h[keyCfg.SHA256], nowMs-window5hMs)
		if keyCfg.PerHour > 0 {
			meta.remHour = keyCfg.PerHour - used1h
		}
		if keyCfg.Per5h > 0 {
			meta.rem5h = keyCfg.Per5h - used5h
		}
		g.mu.Unlock()

		writeJSONError(w, http.StatusForbidden, "DEMO_CRAWL_DISABLED", "当前 Key 不支持整站爬取，请使用正式 Key", reqID, 0, meta, g.cfg.Mode)
		g.writeAccessLog(AccessLogEntry{
			Ts: time.Now().UTC().Format(time.RFC3339Nano), RequestID: reqID, IP: ipKey, Method: r.Method, Path: path,
			Status: http.StatusForbidden, Tier: keyCfg.Tier, KeyName: keyCfg.Name,
			Units: meta.units, Consumed: 0, RemainingHour: maxInt(0, meta.remHour), Remaining5h: maxInt(0, meta.rem5h),
			Event: "block", Code: "DEMO_CRAWL_DISABLED", Ms: time.Since(meta.startAt).Milliseconds(),
		})
		return
	}

	// 请求体校验与改写（scrape / map / crawl / batch）
	if meta.kind == "scrape" || meta.kind == "map" || meta.isAsyncNew != "" {
		rawBody, err := io.ReadAll(io.LimitReader(r.Body, 2<<20))
		_ = r.Body.Close()
		if err != nil {
			writeJSONError(w, http.StatusBadRequest, "BAD_REQUEST", "读取请求体失败", reqID, 0, meta, g.cfg.Mode)
			return
		}
		rewritten, warnMsg, err := validateAndRewriteBody(meta.kind, rawBody)
		if err != nil {
			writeJSONError(w, http.StatusBadRequest, "BAD_REQUEST", err.Error(), reqID, 0, meta, g.cfg.Mode)
			return
		}
		meta.warningMsg = warnMsg
		r.Body = io.NopCloser(bytes.NewReader(rewritten))
		r.TransferEncoding = nil
		r.ContentLength = int64(len(rewritten))
		r.Header.Del("Transfer-Encoding")
		r.Header.Set("Content-Length", strconv.Itoa(len(rewritten)))
	}

	nowMs := g.nowMs()
	var blockStatus int
	var blockCode, blockMsg string
	var retryAfter int
	var acquiredSync bool

	g.mu.Lock()
	g.cleanupLocked(nowMs)
	st := g.getOrCreateIPStateLocked(ipKey, nowMs)
	var used1h, used5h int
	st.HourEvents, used1h = pruneEvents(st.HourEvents, nowMs-window1hMs)
	g.global5h[keyCfg.SHA256], used5h = pruneEvents(g.global5h[keyCfg.SHA256], nowMs-window5hMs)
	st.PollTimes = pruneTimes(st.PollTimes, nowMs-window1mMs)

	// 1. 轮询单独限频 30 次/分钟/IP
	if meta.isPoll != "" {
		if len(st.PollTimes) >= pollLimitPerMin {
			blockStatus = http.StatusTooManyRequests
			blockCode = "POLL_TOO_FAST"
			blockMsg = "轮询过于频繁，请稍后再试"
			waitMs := (st.PollTimes[0] + window1mMs) - nowMs
			retryAfter = maxInt(1, int((waitMs+999)/1000))
		} else {
			st.PollTimes = append(st.PollTimes, nowMs)
		}
	}

	// 2. 异步任务并发锁（crawl 全局 1 / batch 全局 1）
	if blockStatus == 0 && meta.isAsyncNew != "" {
		limitJobs := keyCfg.CrawlJobs
		if meta.isAsyncNew == "batch" && limitJobs <= 0 {
			limitJobs = 1
		}
		if limitJobs > 0 && g.activeJobs[meta.isAsyncNew] >= limitJobs {
			blockStatus = http.StatusTooManyRequests
			blockCode = "CRAWL_BUSY"
			blockMsg = "已有爬取或批量任务正在执行，请等待完成后再试"
			retryAfter = 10
		}
	}

	// 3. 同步接口并发（单 IP 6、全局 6）
	if blockStatus == 0 && meta.isSync {
		syncCap := keyCfg.SyncConc
		if syncCap <= 0 {
			syncCap = 6
		}
		if g.ipSyncUse[ipKey] >= syncCap || g.syncInUse >= syncCap {
			blockStatus = http.StatusServiceUnavailable
			blockCode = "GATEWAY_DEGRADED"
			blockMsg = "并发请求已达上限，请稍后重试"
			retryAfter = 2
		}
	}

	// 4. 双滚动窗口配额（单 IP 小时 20、全站 5h 600）
	if blockStatus == 0 && meta.units > 0 && meta.wouldBlock == "" {
		if keyCfg.PerHour > 0 && used1h+meta.units > keyCfg.PerHour {
			blockStatus = http.StatusTooManyRequests
			blockCode = "RATE_1H"
			blockMsg = "单 IP 每小时配额已用尽，请稍后再试"
			retryAfter = retryAfterFromEvents(st.HourEvents, keyCfg.PerHour, meta.units, window1hMs, nowMs)
		} else if keyCfg.Per5h > 0 && used5h+meta.units > keyCfg.Per5h {
			blockStatus = http.StatusTooManyRequests
			blockCode = "RATE_5H_GLOBAL"
			blockMsg = "全站 5 小时配额已用尽，请稍后再试"
			retryAfter = retryAfterFromEvents(g.global5h[keyCfg.SHA256], keyCfg.Per5h, meta.units, window5hMs, nowMs)
		}
	}

	if blockStatus != 0 && g.cfg.Mode == modeEnforce {
		if keyCfg.PerHour > 0 {
			meta.remHour = keyCfg.PerHour - used1h
		}
		if keyCfg.Per5h > 0 {
			meta.rem5h = keyCfg.Per5h - used5h
		}
		g.mu.Unlock()
		writeJSONError(w, blockStatus, blockCode, blockMsg, reqID, retryAfter, meta, g.cfg.Mode)
		g.writeAccessLog(AccessLogEntry{
			Ts: time.Now().UTC().Format(time.RFC3339Nano), RequestID: reqID, IP: ipKey, Method: r.Method, Path: path,
			Status: blockStatus, Tier: keyCfg.Tier, KeyName: keyCfg.Name,
			Units: meta.units, Consumed: 0, RemainingHour: maxInt(0, meta.remHour), Remaining5h: maxInt(0, meta.rem5h),
			Event: "block", Code: blockCode, Ms: time.Since(meta.startAt).Milliseconds(),
		})
		return
	}

	if blockStatus != 0 && g.cfg.Mode == modeObserve {
		if blockCode == "CRAWL_BUSY" {
			meta.wouldBlock = "would_block_crawl_busy"
		} else {
			meta.wouldBlock = "would_block"
		}
		meta.blockCode = blockCode
	}

	if meta.units > 0 && blockStatus == 0 && meta.wouldBlock == "" {
		ev := ChargeEvent{TsMs: nowMs, Units: meta.units}
		st.HourEvents = append(st.HourEvents, ev)
		g.global5h[keyCfg.SHA256] = append(g.global5h[keyCfg.SHA256], ev)
		used1h += meta.units
		used5h += meta.units
		meta.consumed = meta.units
	}
	if meta.isSync && blockStatus == 0 {
		g.syncInUse++
		g.ipSyncUse[ipKey]++
		acquiredSync = true
	}
	if meta.isAsyncNew != "" && blockStatus == 0 && meta.wouldBlock == "" {
		g.activeJobs[meta.isAsyncNew]++
	} else if meta.isAsyncNew != "" && g.cfg.Mode == modeObserve {
		meta.isAsyncNew = ""
	}

	if keyCfg.PerHour > 0 {
		meta.remHour = keyCfg.PerHour - used1h
	}
	if keyCfg.Per5h > 0 {
		meta.rem5h = keyCfg.Per5h - used5h
	}
	g.mu.Unlock()

	if acquiredSync {
		defer func() {
			g.mu.Lock()
			if g.syncInUse > 0 {
				g.syncInUse--
			}
			if g.ipSyncUse[ipKey] > 0 {
				g.ipSyncUse[ipKey]--
			}
			g.mu.Unlock()
		}()
	}

	r = r.WithContext(context.WithValue(r.Context(), reqContextKey{}, meta))
	g.proxy.ServeHTTP(w, r)
}

func main() {
	var cfg Config
	flag.StringVar(&cfg.ListenAddr, "listen", "127.0.0.1:3011", "listen address")
	flag.StringVar(&cfg.UpstreamURL, "upstream", "http://127.0.0.1:3002", "upstream firecrawl url")
	flag.StringVar(&cfg.KeysFile, "keys", "/etc/keygw/keys.json", "keys json path")
	flag.StringVar(&cfg.StateFile, "state", "/var/lib/keygw/state.json", "state snapshot path")
	flag.StringVar(&cfg.AccessLog, "access-log", "/var/log/keygw/access.ndjson", "ndjson access log path")
	flag.StringVar(&cfg.Mode, "mode", modeObserve, "gateway mode: observe or enforce")
	flag.DurationVar(&cfg.SaveInterval, "save-interval", 30*time.Second, "state snapshot interval")
	flag.DurationVar(&cfg.JobTTL, "job-ttl", defaultJobTTL, "async crawl/batch job lock ttl")
	flag.Parse()

	if cfg.Mode != modeObserve && cfg.Mode != modeEnforce {
		log.Fatalf("invalid -mode %q (must be observe or enforce)", cfg.Mode)
	}

	gw, err := NewGateway(cfg)
	if err != nil {
		log.Fatalf("init gateway failed: %v", err)
	}

	stop := make(chan struct{})
	gw.StartBackground(stop)
	watchReloadSignal(func() {
		if err := gw.LoadKeys(); err != nil {
			log.Printf("reload keys failed: %v", err)
		} else {
			log.Printf("reloaded keys from %s", cfg.KeysFile)
		}
	})

	srv := &http.Server{
		Addr:              cfg.ListenAddr,
		Handler:           gw,
		ReadHeaderTimeout: 10 * time.Second,
	}

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	go func() {
		<-sigCh
		close(stop)
		_ = srv.Close()
	}()

	log.Printf("keygw listening on %s (mode=%s, job_ttl=%s, upstream=%s)", cfg.ListenAddr, cfg.Mode, gw.cfg.JobTTL, cfg.UpstreamURL)
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatalf("server error: %v", err)
	}
	gw.Close()
}
