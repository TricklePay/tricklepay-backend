# Tokens Endpoint (`GET /v1/tokens`)

`GET /v1/tokens` (and the deprecated unversioned alias `GET /tokens`) returns each distinct token contract observed in indexed streams along with its aggregate stream count and total deposited/streamed amount.

## Response Format

Each item in the returned array contains:

- `token` (`string`): Stellar contract address of the token.
- `streamCount` (`number`): Total number of streams using this token.
- `totalAmount` (`string`): Decimal-string sum of stream amounts aggregated in the database so precision is never lost.

### Example

```json
[
  {
    "token": "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75",
    "streamCount": 42,
    "totalAmount": "12500000000"
  }
]
```

## Important Semantics

- **Totals include completed and cancelled streams:** `streamCount` and `totalAmount` aggregate across all indexed streams regardless of lifecycle status, reflecting historical volume rather than only currently active balances.
- **Amounts are not comparable between tokens:** `totalAmount` is denominated in each token's smallest base unit (stroops / raw integer decimals). Tokens have different decimal precisions (for example, 7 decimals vs 6 or 18 decimals) and different unit values, so raw `totalAmount` values must not be compared or summed across tokens.
- **Caching:** Responses include `Cache-Control: public, max-age=30` (30-second cache TTL).

For filtering individual streams by `token` or other parameters, see [docs/query-parameters.md](query-parameters.md).
