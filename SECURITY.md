# Security policy

This page says what is specific to Vigil. Everything else, such as safe testing, disclosure and response times, is in the [Octacity security policy](https://github.com/octacity-org/.github/blob/main/SECURITY.md).

## Reporting a problem

Please do not open a public issue for a security problem. Report it privately: open the **Security** tab of this repository and choose **[Report a vulnerability](https://github.com/octacity-org/vigil/security/advisories/new)**.

Say which version or commit you used, what happens, and how to reproduce it. Do not include your own API keys or your data directory.

## Which versions get fixes

| Version | Gets fixes |
|---|---|
| `main` | yes |
| The latest release | yes, as a new release |
| Older releases | no, please update |

Vigil has not been released yet, so today only `main` gets fixes.

## What matters most in Vigil

Vigil runs on your own computer, and its web app and API are reachable only from there (`127.0.0.1`). These are examples of problems to report privately:

- Another website or another computer can reach the API or read its data.
- A saved API key is shown, logged, or sent to an address it was not saved for.
- A downloaded KAP file, an import or a backup can write outside the data directory or run code.

A wrong number or a missing finding is not a security problem. Please open a normal issue for it.
