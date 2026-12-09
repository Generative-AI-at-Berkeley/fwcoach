---
'@fwcoach/collector': minor
---

`JamfCredentialProvider` registers the device with the Jamf-provisioned credential, keeps the device credential in `stateDir/device.json` (mode 0600), and rotates it before the expiry in its `exp` claim. If the pipeline answers a rotation with 401 or 403, including for an expired credential, it registers again, at most once a day. Other rotation failures are rethrown and never register. `deviceId()` reads the stored ID without a network call, so an offline device keeps collecting. Concurrent callers share one request, and register and rotate keep any path prefix on the ingest URL. New `FWCOACH_REGISTRATION_CREDENTIAL_PATH`, `FWCOACH_REGISTER_PATH` and `FWCOACH_ROTATE_PATH` settings.
