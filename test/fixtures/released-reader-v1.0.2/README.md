# Released receipt reader compatibility fixture

These two modules are byte-for-byte copies from the project's MIT-licensed `v1.0.2` release source. The annotated tag object is `2bde57a4ef779a50009d771c93b397942d174bda`; its peeled source commit is `5d40fd0a14b75dc27b0af6035c1a0b923d7e96ec`. They are different Git objects. `provenance.json` records source paths, Git blob identities and SHA-256 digests.

Do not format, simplify, regenerate from current source, or redirect these modules to the current parser. `released-reader-outcomes.test.mjs` verifies exact bytes and blob identities without requiring Git history during CI. This fixture characterizes the released reader; it is not an installer compatibility gate by itself.

The original protected-storage module imports `@bufbuild/protobuf/wire`. No dependency is vendored here. The test deliberately uses the same locked `@bufbuild/protobuf` version **2.17.0**, registry integrity and installed version as the release, checked explicitly against provenance. A dependency update must visibly fail this contract and receive an explicit compatibility review; silently testing old source with a new decoder is unacceptable.

Only pure reader/cipher APIs run against synthetic encrypted temporary files and in-memory fixture keys. Tests never invoke managed-key loading/creation, DPAPI, migrations, native sessions or installation lifecycle operations. Tampered copies are deliberate synthetic test inputs, not production data. Failure leaves input bytes unchanged.
