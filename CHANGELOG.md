# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0] - 2027-01-02

### Added

- `LatchGuard` node (`Run Once` operation, `usableAsTool: true`) and `LatchGuard API` credentials.
- Idempotent sub-workflow execution with replay, in-flight waiting, human-in-the-loop approvals, `latchguardNotPerformed` handling, paused sub-workflow detection (`waitTill` cleanup), and batch error semantics.
- Light and dark SVG icons derived from the LatchGuard brand mark.
- Starter example workflows in `examples/` (`charge-order.json`, `charge-once.json`, `refund-order.json`, `refund-tool.json`).
- Unit test suite and Docker-based real n8n E2E test suite.
