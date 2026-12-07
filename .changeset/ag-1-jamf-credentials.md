---
'@fwcoach/collector': minor
---

`JamfCredentialProvider` registers the device with the Jamf-provisioned credential, keeps the device credential in `stateDir/device.json` (mode 0600), and rotates it before the expiry in its `exp` claim. If the pipeline answers a rotation with 401 or 403, including for an expired credential, it registers again. Other rotation failures are rethrown and never register. Concurrent callers share one request, and register and rotate keep any path prefix on the ingest URL. New `FWCOACH_REGISTRATION_CREDENTIAL_PATH` setting.
