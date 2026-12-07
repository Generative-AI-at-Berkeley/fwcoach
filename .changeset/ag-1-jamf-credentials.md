---
'@fwcoach/collector': minor
---

`JamfCredentialProvider` registers the device with the Jamf-provisioned credential, keeps the device credential in `stateDir/device.json` (mode 0600), and rotates it before the expiry in its `exp` claim. New `FWCOACH_REGISTRATION_CREDENTIAL_PATH` setting.
