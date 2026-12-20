# DEMO — Gated Action with Fail-Closed Enforcement

This demo shows the complete flow: an agent proposes an action, the gate **fails closed** (denies without approval), the owner approves via cryptographic signature, and the action is then permitted with a tamper-evident receipt.

## Prerequisites

```bash
npm install
```

## Use a throwaway store

Lotor keeps one store for its receipts and keys at `~/.lotor` (or wherever `LOTOR_HOME` points), and the demo appends to it — the chain is append-only, so nothing the demo writes can be removed afterwards. Point the demo at a throwaway store first and it touches nothing real. The variable lasts for this terminal only, so run every step in the same terminal.

These commands clear any earlier demo store and point `LOTOR_HOME` at it:

**PowerShell:**
```powershell
$env:LOTOR_HOME = Join-Path ([IO.Path]::GetTempPath()) 'lotor-demo'
Remove-Item -Recurse -Force (Join-Path ([IO.Path]::GetTempPath()) 'lotor-demo') -ErrorAction SilentlyContinue
```

**Bash:**
```bash
export LOTOR_HOME="${TMPDIR:-/tmp}/lotor-demo"
rm -rf "${TMPDIR:-/tmp}/lotor-demo"
```

The delete names the demo path in full rather than `LOTOR_HOME`, so it can never remove a real store.

## Step 1: Initialize the approval key

The owner sets a passphrase once. The private key is **never written to disk** — it's derived from the passphrase at signing time.

```bash
npm run approve:init
```

You'll be prompted for a passphrase (and confirmation). Only the public key is written, to `keys/approval.pub` inside the demo store. If a key is already there, the command refuses to run (exit 2) rather than overwrite it.

**Note:** This command requires a TTY and cannot be run in a non-interactive environment.

## Step 2: Ingest a synthetic session

Create a session receipt (this simulates an agent session being logged):

```bash
npm run ingest -- test-data/sample-session.jsonl
```

**Expected output:**
```
Ingested session <session-id> subsession=0 seq=0 hash=<first-16-chars>...
```

## Step 3: Attempt a gated action WITHOUT approval

Without an approval token, the gate **denies by default**:

```bash
npm run gate -- --action-file test-data/sample-action.json
```

**Expected response:**
```json
{
  "decision": "denied",
  "reason": "no approval token provided",
  "receiptSeq": 1
}
```

A **denial receipt** is appended to the chain. This is the "fail closed" behavior — the gate defaults to DENY.

## Step 4: Owner creates an approval token

The owner approves a specific action by signing its canonical representation:

```bash
npm run approve -- --action-file test-data/sample-action.json --out my-token.json
```

**Enter your passphrase** when prompted. The token is written to `my-token.json` and printed to stdout:

```json
{
  "request": "{\"action\":\"delete_sensitive_files\",\"params\":{\"pattern\":\"*.key\"}}",
  "nonce": "<base64url-nonce>",
  "timestamp": 1721563200000,
  "signature": "<hex-signature>"
}
```

The token file (`my-token.json`) is gitignored — do not commit it.

A token is valid for **60 minutes** and for **one use**. Sign it, spend it on step 5, and it is spent; a retry or a replay after that is denied.

**Note:** This command requires a TTY and cannot be run in a non-interactive environment.

## Step 5: Attempt the same action WITH approval

Now call `gate` with the approval token file:

```bash
npm run gate -- --action-file test-data/sample-action.json --token-file my-token.json
```

**Expected response:**
```json
{
  "decision": "approved",
  "approvalNonce": "<nonce-from-token>",
  "receiptSeq": 2
}
```

An **approval receipt** is appended to the chain. The action is now authorized.

## Step 6: View receipts

View both receipts (the session receipt + the gated action receipts) with the receipt view:

```bash
npm run receipts
```

**Expected:** A morning-after summary showing:
- Total chain entries: 3
- Session receipts: 1
- Approved: 1
- Denied: 1
- Status: ✓ Chain intact

## Clean up

The demo store is no longer needed. Delete it with the same full-path commands and clear the variable, so later commands in this terminal use the real store again. Also delete the token file from step 4.

**PowerShell:**
```powershell
Remove-Item -Recurse -Force (Join-Path ([IO.Path]::GetTempPath()) 'lotor-demo') -ErrorAction SilentlyContinue
Remove-Item Env:LOTOR_HOME
Remove-Item my-token.json -ErrorAction SilentlyContinue
```

**Bash:**
```bash
rm -rf "${TMPDIR:-/tmp}/lotor-demo"
unset LOTOR_HOME
rm -f my-token.json
```

## What This Proves

1. **Fail-closed enforcement**: Without a valid approval token, the action is denied. No prose to argue with — just a structured denial.
2. **Cryptographic binding**: The approval token is bound to the specific action. Use the token for a different action → denied.
3. **Replay protection**: Using the same token twice → denied (second time is replay).
4. **Tamper-evident receipts**: Both denial and approval are recorded on the signed chain. The owner can audit every gate decision.

## Known Limits (CP-3 honest gaps)

See [KNOWN-LIMITS.md](KNOWN-LIMITS.md) for v1 limitations.

## Summary

```
┌─────────────────┐     ┌─────────────────┐     ┌─────────────────┐
│  Agent proposes │────>│  Gate checks    │────>│  No token?      │
│  action         │     │  approval token │     │  DENIED + receipt│
└─────────────────┘     └─────────────────┘     └─────────────────┘
                              │
                              │ Owner signs
                              ▼
                       ┌─────────────────┐
                       │  Valid token?   │
                       │  APPROVED +     │
                       │  receipt        │
                       └─────────────────┘
```

The gate is the enforcement primitive. It makes "you own these agents, not them" a demonstrated fact.
