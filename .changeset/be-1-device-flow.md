---
'@fwcoach/contracts': minor
---

Adds the device flow agreed on #59: `DEVICE_REGISTER_PATH`, `DEVICE_CREDENTIAL_PATH`, and the 200 shapes `DeviceRegistration` (`device_id`, `credential`) and `DeviceCredentialRotation` (`credential`). The credential is a JWT; read its lifetime from `exp`.
