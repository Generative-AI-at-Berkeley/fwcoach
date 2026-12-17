---
'@fwcoach/api': minor
'@fwcoach/contracts': minor
---

`GET /v1/fleet/health` returns data for platform admins: device counts, devices silent for more than 24 hours, collector versions, uploads per day, rejections by reason, buffer evictions and expiring credentials. `api.FleetHealth` gains the optional fields `devices.silent`, `devices.unassigned`, `silentDevices`, `bufferEvictions` and `credentialsExpiring`.
