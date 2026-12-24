# Tricklepay Monitoring Dashboard

This directory contains a pre-built Grafana dashboard for monitoring Tricklepay indexer and service health.

## Overview

The `monitoring-dashboard.json` file is a Grafana dashboard that displays:

- **Indexer Lag** — Gap between the chain's latest ledger and the highest ledger the indexer has applied, in ledgers
- **Errors** — Rate of poll iteration errors and RPC errors (per minute)
- **HTTP Requests** — Rate of HTTP requests by method, route, and status code (per minute)
- **Indexer Poll Health** — Rate of successful poll iterations (per minute)
- **Poll Failure State** — Number of consecutive poll iterations that have failed since the last success
- **Events Applied** — Rate of contract events successfully applied to the database (per minute, by outcome)

All panels use metrics that are actively exposed by the Tricklepay service and available at the `/metrics` endpoint.

## Importing into Grafana

### Option 1: Via UI

1. Open Grafana in your browser
2. Navigate to **Dashboards** → **+ New** → **Import**
3. Click **Upload JSON file** and select `monitoring-dashboard.json`
4. Select your Prometheus datasource when prompted
5. Click **Import**

### Option 2: Via API

```bash
curl -X POST http://grafana:3000/api/dashboards/db \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer YOUR_API_TOKEN" \
  -d @monitoring-dashboard.json
```

### Option 3: Manual File Copy

If you have direct filesystem access to Grafana:

1. Copy `monitoring-dashboard.json` to your Grafana provisioning directory:
   ```bash
   cp monitoring-dashboard.json /var/lib/grafana/dashboards/
   ```
2. Restart Grafana
3. The dashboard will appear in your dashboard list

## Metrics Required

The dashboard requires the following Prometheus metrics to be available. All are exposed by the Tricklepay service:

- `tricklepay_indexer_lag_ledgers` — Gauge
- `tricklepay_indexer_poll_errors_total` — Counter
- `tricklepay_rpc_errors_total` — Counter (with `operation` label)
- `tricklepay_http_requests_total` — Counter (with `method`, `route`, `status` labels)
- `tricklepay_indexer_poll_success_total` — Counter
- `tricklepay_indexer_consecutive_failures` — Gauge
- `tricklepay_indexer_events_applied_total` — Counter (with `kind`, `outcome` labels)

## Scraping Configuration

Add this to your Prometheus `scrape_configs`:

```yaml
scrape_configs:
  - job_name: 'tricklepay'
    static_configs:
      - targets: ['localhost:3000']
    metrics_path: '/metrics'
    scheme: 'http'
    scrape_interval: '15s'
    scrape_timeout: '10s'
```

If the `/metrics` endpoint requires authentication via bearer token (configured with `METRICS_TOKEN`):

```yaml
scrape_configs:
  - job_name: 'tricklepay'
    static_configs:
      - targets: ['localhost:3000']
    metrics_path: '/metrics'
    scheme: 'http'
    bearer_token: 'your-metrics-token-here'
    scrape_interval: '15s'
    scrape_timeout: '10s'
```

## Customization

The dashboard uses a 30-second refresh interval and displays the last 6 hours of data by default. You can customize these in Grafana after import:

- Click the **Dashboard Settings** (gear icon)
- Under **General**, adjust the refresh interval or timezone
- Use the time picker at the top-right to change the time range

## Troubleshooting

### No data appears in panels

1. Verify that Prometheus is scraping `/metrics` from the Tricklepay service
2. Check that the datasource is correctly selected in the dashboard (dropdown at top)
3. Run a test query in Prometheus to confirm metrics are present:
   ```
   tricklepay_indexer_lag_ledgers
   ```

### Panels show "No data"

This is normal for newly started instances — wait a few scrape intervals (default 15 seconds) for metrics to appear.

## See Also

- `docs/alerting.md` — Example Prometheus alert rules and threshold rationale
- `docs/CONFIGURATION.md` — Configuration options including `METRICS_TOKEN` for authentication
- `/metrics` endpoint — Raw Prometheus format metrics exposed by the service
