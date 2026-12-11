/**
 * pricing-snapshot.ts - offline copy of the `pricing` block of
 * https://xrpdomains.xyz/config/app.config.json (updated_at 2026-11-30T05:07:00Z).
 *
 * Used ONLY when the live config cannot be fetched, so quotes never fall back
 * to stale hardcoded multipliers. Refresh it whenever app.config.json changes:
 *   node scripts/sync-pricing-snapshot.mjs <path-or-url to app.config.json>
 */
export const PRICING_SNAPSHOT_UPDATED_AT = '2026-11-30T05:07:00Z';

export const PRICING_SNAPSHOT = {
  "version": 2,
  "currencies": {
    "XRP": {
      "symbol": "XRP",
      "issuer": null,
      "currency_code": null,
      "decimals": 6,
      "display_decimals": 2,
      "requires_trustline": false
    },
    "RLUSD": {
      "active": false,
      "payment_enabled": false,
      "symbol": "RLUSD",
      "issuer": "rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De",
      "currency_code": "524C555344000000000000000000000000000000",
      "decimals": 2,
      "display_decimals": 2,
      "requires_trustline": true,
      "trustline_limit": "1000000",
      "pegged_to": "USD"
    }
  },
  "rate_sources": [
    {
      "name": "coingecko",
      "endpoint": "https://api.coingecko.com/api/v3/simple/price?ids=ripple&vs_currencies=usd",
      "json_path": "ripple.usd",
      "timeout_ms": 2000
    },
    {
      "name": "bitstamp",
      "endpoint": "https://www.bitstamp.net/api/v2/ticker/xrpusd/",
      "json_path": "last",
      "timeout_ms": 2000
    },
    {
      "name": "bitfinex",
      "endpoint": "https://api-pub.bitfinex.com/v2/ticker/tXRPUSD",
      "json_path": "6",
      "timeout_ms": 2000
    }
  ],
  "rate_cache_ttl_sec": 60,
  "rate_max_age_sec": 300,
  "rate_max_deviation_pct": 8,
  "tiers": {
    "1": {
      "label": "1 character",
      "min_length": 1,
      "max_length": 1
    },
    "2": {
      "label": "2 characters",
      "min_length": 2,
      "max_length": 2
    },
    "3": {
      "label": "3 characters",
      "min_length": 3,
      "max_length": 3
    },
    "4": {
      "label": "4 characters",
      "min_length": 4,
      "max_length": 4
    },
    "10": {
      "label": "10+ characters",
      "min_length": 10,
      "max_length": null
    },
    "5_6": {
      "label": "5-6 characters",
      "min_length": 5,
      "max_length": 6
    },
    "7_9": {
      "label": "7-9 characters",
      "min_length": 7,
      "max_length": 9
    }
  },
  "tlds": {
    ".xrp": {
      "active": true,
      "label": ".xrp",
      "prices_xrp": {
        "1": 4000,
        "2": 2000,
        "3": 300,
        "4": 60,
        "10": 10,
        "5_6": 20,
        "7_9": 15
      },
      "discount_pct": 0
    },
    ".xrpl": {
      "active": true,
      "label": ".xrpl",
      "prices_xrp": {
        "1": 4000,
        "2": 2000,
        "3": 300,
        "4": 60,
        "10": 10,
        "5_6": 20,
        "7_9": 15
      },
      "discount_pct": 0
    },
    ".rlusd": {
      "active": true,
      "label": ".rlusd",
      "prices_xrp": {
        "1": 4000,
        "2": 2000,
        "3": 300,
        "4": 60,
        "10": 10,
        "5_6": 20,
        "7_9": 15
      },
      "discount_pct": 0
    },
    ".xrpfi": {
      "active": true,
      "label": ".xrpfi",
      "prices_xrp": {
        "1": 4000,
        "2": 2000,
        "3": 300,
        "4": 60,
        "10": 10,
        "5_6": 20,
        "7_9": 15
      },
      "discount_pct": 0
    }
  },
  "subname_xrp": 1,
  "global_discount": {
    "active": true,
    "pct": 70,
    "code": "RELAUNCH",
    "valid_until": "2026-12-31T23:59:59Z",
    "note": "Relaunch flat discount: 70% off all main-domain tiers (base prices unchanged). 10+ base 10 -> 3 XRP."
  }
} as const;
