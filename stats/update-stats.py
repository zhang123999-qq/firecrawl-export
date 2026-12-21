#!/usr/bin/env python3
"""统计 Firecrawl API 调用次数。

特性：
- 幂等：重复执行不翻倍；与持久化 history.json 按日取 max()，抗日志轮转。
- 准确：排除被 Nginx 拦截的 401/403/429/503，并将任意日志时区正确转换到北京时间 (UTC+8)。
- 安全：使用临时文件 + os.replace() 原子写入，避免 Nginx 读到半写 JSON；支持 Unix 文件锁防 cron 并发冲突。
"""
import argparse
import gzip
import json
import os
import re
import tempfile
from contextlib import nullcontext
from datetime import datetime, timedelta, timezone

try:
    import fcntl
except ImportError:  # Windows 等非 POSIX 环境
    fcntl = None

DEFAULT_LOG_DIR = os.environ.get('FIRECRAWL_LOG_DIR', '/var/log/nginx')
DEFAULT_STATS_DIR = os.environ.get('FIRECRAWL_STATS_DIR', '/opt/firecrawl/stats')
DEFAULT_KEYGW_LOG = os.environ.get('KEYGW_ACCESS_LOG', '/var/log/keygw/access.ndjson')
CST = timezone(timedelta(hours=8))

LINE_RE = re.compile(
    r'"(?:POST|GET) /(?:v1|v2)/(?:scrape|crawl|search|extract|map|batch)[^"]*" (\d{3})'
)
TS_RE = re.compile(r'\[(\d{2}/[A-Za-z]{3}/\d{4}:\d{2}:\d{2}:\d{2} [+-]\d{4})\]')
EXCLUDED_STATUSES = {'401', '403', '429', '503'}


def discover_log_files(log_dir):
    """发现 access.log 及轮转日志（支持 .1/.gz 与 dateext 格式）。"""
    if not os.path.isdir(log_dir):
        return []
    names = sorted(os.listdir(log_dir))
    names_set = set(names)
    candidates = []
    for name in names:
        if name.endswith('.gz') and name[:-3] in names_set:
            continue
        if name == 'access.log' or name.startswith('access.log.') or name.startswith('access.log-'):
            path = os.path.join(log_dir, name)
            if os.path.isfile(path):
                candidates.append(path)
    return candidates


def iter_lines(log_dir):
    """逐行读取日志（兼容普通文本与 .gz 压缩日志）。"""
    for path in discover_log_files(log_dir):
        try:
            opener = gzip.open if path.endswith('.gz') else open
            with opener(path, 'rt', encoding='utf-8', errors='ignore') as fh:
                for line in fh:
                    yield line
        except OSError:
            continue


def load_history(state_path):
    """安全加载历史统计字典，容错空文件、[] 占位或损坏 JSON。"""
    if not os.path.exists(state_path):
        return {}
    try:
        with open(state_path, 'r', encoding='utf-8') as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        return {}
    if not isinstance(data, dict):
        return {}
    cleaned = {}
    for day, count in data.items():
        if isinstance(day, str) and isinstance(count, (int, float)) and not isinstance(count, bool):
            cleaned[day] = max(0, int(count))
    return cleaned


def atomic_write_json(target_path, payload):
    """原子写入 JSON，防止 Nginx 并发读取时读到截断内容。"""
    parent = os.path.dirname(os.path.abspath(target_path))
    os.makedirs(parent, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix='.tmp-', suffix='.json', dir=parent)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as fh:
            json.dump(payload, fh, ensure_ascii=False, sort_keys=True)
            fh.write('\n')
            fh.flush()
            os.fsync(fh.fileno())
        # mkstemp 默认 0600，nginx worker (www-data) 读不了会导致 /stats 403
        os.chmod(tmp_path, 0o644)
        os.replace(tmp_path, target_path)
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


def file_lock(lock_path):
    """POSIX 环境下加非阻塞/阻塞互斥锁，防止 cron 任务重叠执行。"""
    if fcntl is None:
        return nullcontext()

    class _LockCtx:
        def __init__(self, path):
            self.path = path
            self.fh = None

        def __enter__(self):
            os.makedirs(os.path.dirname(os.path.abspath(self.path)), exist_ok=True)
            self.fh = open(self.path, 'w', encoding='utf-8')
            fcntl.flock(self.fh.fileno(), fcntl.LOCK_EX)
            return self

        def __exit__(self, exc_type, exc, tb):
            try:
                fcntl.flock(self.fh.fileno(), fcntl.LOCK_UN)
            finally:
                self.fh.close()

    return _LockCtx(lock_path)


def discover_ndjson_files(ndjson_path):
    """发现 access.ndjson 及其轮转文件（兼容 .1/.gz 且避免 .1 与 .1.gz 重复计数）。"""
    if not ndjson_path:
        return []
    log_dir = os.path.dirname(os.path.abspath(ndjson_path))
    base = os.path.basename(ndjson_path)
    if not os.path.isdir(log_dir):
        return []
    names = sorted(os.listdir(log_dir))
    names_set = set(names)
    files = []
    for name in names:
        if name.endswith('.gz') and name[:-3] in names_set:
            continue
        if name == base or name.startswith(base + '.') or name.startswith(base + '-'):
            full = os.path.join(log_dir, name)
            if os.path.isfile(full):
                files.append(full)
    return files


def summarize_by_tier(keygw_log_path, today_cst):
    """读取 keygw NDJSON（含轮转，不含 Authorization），仅统计 event=allow 的真实放行用量。"""
    by_tier = {}
    for fpath in discover_ndjson_files(keygw_log_path):
        try:
            opener = gzip.open if fpath.endswith('.gz') else open
            with opener(fpath, 'rt', encoding='utf-8', errors='ignore') as fh:
                for line in fh:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        rec = json.loads(line)
                    except ValueError:
                        continue
                    if not isinstance(rec, dict):
                        continue
                    # P0-3: observe 下的 would_block / would_block_crawl_busy 与 block/error 均不计入真实用量
                    if rec.get('event') != 'allow':
                        continue
                    tier = rec.get('tier')
                    status = rec.get('status')
                    if not isinstance(tier, str) or not tier or not isinstance(status, int) or status >= 400:
                        continue
                    bucket = by_tier.setdefault(
                        tier, {'total_requests': 0, 'today_requests': 0, 'total_units': 0, 'today_units': 0}
                    )
                    consumed = rec.get('consumed', 0)
                    if not isinstance(consumed, (int, float)) or isinstance(consumed, bool):
                        consumed = 0
                    consumed = max(0, int(consumed))
                    bucket['total_requests'] += 1
                    bucket['total_units'] += consumed
                    ts_raw = rec.get('ts', '')
                    if isinstance(ts_raw, str) and ts_raw:
                        try:
                            dt = datetime.fromisoformat(ts_raw.replace('Z', '+00:00'))
                            if dt.astimezone(CST).strftime('%Y-%m-%d') == today_cst:
                                bucket['today_requests'] += 1
                                bucket['today_units'] += consumed
                        except ValueError:
                            pass
        except OSError:
            continue
    return dict(sorted(by_tier.items()))


def compute_stats(log_dir, state_path, out_path, keygw_log_path=DEFAULT_KEYGW_LOG):
    """解析日志并更新 history.json 与 usage.json。"""
    fresh = {}
    for line in iter_lines(log_dir):
        m = LINE_RE.search(line)
        if not m or m.group(1) in EXCLUDED_STATUSES:
            continue
        t = TS_RE.search(line)
        if not t:
            continue
        try:
            dt = datetime.strptime(t.group(1), '%d/%b/%Y:%H:%M:%S %z')
        except ValueError:
            continue
        day = dt.astimezone(CST).strftime('%Y-%m-%d')
        fresh[day] = fresh.get(day, 0) + 1

    lock_path = os.path.join(os.path.dirname(os.path.abspath(state_path)), '.update-stats.lock')
    with file_lock(lock_path):
        hist = load_history(state_path)
        for day, count in fresh.items():
            hist[day] = max(hist.get(day, 0), count)

        now_cst = datetime.now(CST)
        today = now_cst.strftime('%Y-%m-%d')
        hist.setdefault(today, 0)
        sorted_hist = dict(sorted(hist.items()))

        atomic_write_json(state_path, sorted_hist)
        total = sum(sorted_hist.values())
        usage = {
            'today': sorted_hist.get(today, 0),
            'total': total,
            'updated_at': now_cst.strftime('%Y-%m-%d %H:%M'),
            'by_tier': summarize_by_tier(keygw_log_path, today),
        }
        atomic_write_json(out_path, usage)
    return usage


def main():
    parser = argparse.ArgumentParser(description='统计 Firecrawl Nginx API 调用量')
    parser.add_argument('--log-dir', default=DEFAULT_LOG_DIR, help='Nginx 日志目录')
    parser.add_argument(
        '--state',
        default=os.path.join(DEFAULT_STATS_DIR, 'history.json'),
        help='按天历史状态文件路径',
    )
    parser.add_argument(
        '--out',
        default=os.path.join(DEFAULT_STATS_DIR, 'usage.json'),
        help='实时汇总输出文件路径',
    )
    parser.add_argument(
        '--keygw-log',
        default=DEFAULT_KEYGW_LOG,
        help='keygw NDJSON 访问日志路径',
    )
    args = parser.parse_args()

    usage = compute_stats(args.log_dir, args.state, args.out, args.keygw_log)
    print(f"today={usage['today']} total={usage['total']}")


if __name__ == '__main__':
    main()
