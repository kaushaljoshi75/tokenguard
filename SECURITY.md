# Security Policy

## Supported Versions

| Version | Supported |
| :--- | :--- |
| `1.0.x` | Yes |

## Reporting a Vulnerability

If you discover a security vulnerability in **TokenGuard** (for example, rate-limit bypasses, Lua script injection, header spoofing vectors, or denial-of-service risks):

1. **Do not** open a public GitHub issue for unpatched security vulnerabilities.
2. Report it privately by emailing **kaushaljoshi75@gmail.com** with:
   - A clear description of the vulnerability and potential impact.
   - Steps or a minimal script to reproduce the issue.
   - Any suggested remediation if known.
3. You can expect an initial acknowledgment within **48 hours** and a status update on remediation within **7 days**.

## Deployment Hardening Notes

- **Identity Spoofing (`X-User-Id`):** In production behind an API gateway or auth middleware, override `extractUserKey` in `createFastifyRateLimiterHook` / `createExpressRateLimiterMiddleware` to read a verified JWT subject (`sub`), authenticated API key, or trusted proxy header rather than accepting raw client-supplied `X-User-Id` headers.
- **Internal Observability Routes:** Restrict `/internal/metrics` and `/internal/metrics/reset` at your reverse proxy or VPC boundary so external clients cannot reset rate-limiter telemetry.
- **Redis Authentication & Network Isolation:** Always set `REDIS_PASSWORD` and bind Redis to private network interfaces in production environments.
