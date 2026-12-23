# Example Prometheus Alert Rules

[`alert-rules.yml`](alert-rules.yml) contains ready-to-use Prometheus alert rules for the metrics exposed at `/metrics`. Copy or mount it into your Prometheus rules directory and reference it from `rule_files` in `prometheus.yml`:

```yaml
rule_files:
  - /etc/prometheus/rules/tricklepay-alert-rules.yml
```

Each rule carries a `runbook_url` annotation linking to the operator guide for that symptom. The thresholds below are starting points: adjust them for your `INDEXER_POLL_INTERVAL_MS`, `INDEXER_BACKOFF_MAX_MS`, `INDEXER_LAG_WARN_LEDGERS`, contract activity, and traffic levels. Prometheus counters reset when the process restarts.

| Alert | Metric | Condition | Threshold rationale | Runbook |
|---|---|---|---|---|
| `TricklePayIndexerLagHigh` | `tricklepay_indexer_lag_ledgers` | `> 1000` for `30m` | Matches the default `INDEXER_LAG_WARN_LEDGERS` (1000 ledgers, roughly 1.5 hours of ledgers). The 30-minute duration avoids alerting on a brief catch-up. A large lag can also be a backfill or a quiet contract, so this is a warning to investigate, not proof of a stall. | [indexer-lag.md](indexer-lag.md) |
| `TricklePayIndexerConsecutiveFailures` | `tricklepay_indexer_consecutive_failures` | `>= 3` for `5m` | With the default 5-second poll interval, three consecutive failures already put the poller into backoff (about 40 seconds before the next retry, capped at 60 seconds). Staying at three or more failures for 5 minutes means retries are not resolving the underlying error. | [indexer-stalled-runbook.md](indexer-stalled-runbook.md) |
| `TricklePayIndexerPollErrors` | `tricklepay_indexer_poll_errors_total` | `rate(...[5m]) > 0` for `5m` | Any sustained rate of unhandled poll errors. A single transient error clears as the 5-minute rate window passes; continuous errors keep the condition true past the 5-minute `for` period. | [indexer-stalled-runbook.md](indexer-stalled-runbook.md) |
| `TricklePayIndexerPollStale` | `tricklepay_indexer_poll_last_success_timestamp_seconds` | `time() - metric > 300` for `5m` | No successful poll for 5 minutes, which is well beyond the default 5-second poll interval and 60-second maximum retry backoff. The extra 5-minute `for` period tolerates a slow start; a timestamp of `0` (no success since process start) also matches. Raise the 300-second value if you have configured a larger `INDEXER_BACKOFF_MAX_MS`. | [indexer-stalled-runbook.md](indexer-stalled-runbook.md) |
| `TricklePayRateLimitRejections` | `tricklepay_http_requests_total{status="429"}` | `sum(rate(...[5m])) > 1` for `10m` | Sustained rejection of more than one request per second (about 600 rejections over 10 minutes). Isolated bursts or one client briefly hitting a limit will not alert; a sustained rate suggests a client is repeatedly throttled or the configured limits are too tight. Adjust to your expected traffic. | [rate-limiting.md](rate-limiting.md) |

## See Also

- [monitoring-dashboard-setup.md](monitoring-dashboard-setup.md) — importing the Grafana dashboard and configuring Prometheus scraping
- [indexer-retry-backoff.md](indexer-retry-backoff.md) — poll interval and exponential backoff defaults
- [public-url-and-metrics-token.md](public-url-and-metrics-token.md) — scraping `/metrics` with `METRICS_TOKEN`
