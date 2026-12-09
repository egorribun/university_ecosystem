# ADR-001: Argon2id for Password Hashing

## Status
Accepted

## Context
We needed to choose a password hashing algorithm that balances security, performance, and future-proofing.

## Decision
We chose **Argon2id** as our password hashing algorithm.

## Rationale
1. **Winner of Password Hashing Competition (2015)** - Academic peer review
2. **Memory-hard** - Resistant to GPU/ASIC attacks
3. **Argon2id variant** - Combines Argon2i (side-channel resistance) and Argon2d (GPU resistance)
4. **Configurable** - Memory, iterations, parallelism tunable
5. **Modern** - Recommended by OWASP 2024

## Alternatives Considered
- **bcrypt**: Good, but lacks memory-hardness. Vulnerable to specialized hardware.
- **scrypt**: Memory-hard but complex to tune correctly.
- **PBKDF2**: Legacy, not memory-hard.

## Consequences
- Slightly higher memory usage during login (originally estimated at ~64 MB; production runtime in `app/auth/security.py` is configured to time cost 3, memory 32 MiB / 32768 KiB, parallelism 4)
- Requires `argon2-cffi` exclusively (`passlib` is not used)
- Migration script needed if switching from bcrypt

## References
- [OWASP Password Storage Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)
- [RFC 9106: Argon2](https://www.rfc-editor.org/rfc/rfc9106)
