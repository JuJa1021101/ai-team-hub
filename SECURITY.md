# Security Policy

## Current status

AI Team Hub is currently an architecture and design repository. It does not yet contain a production implementation. Security review is still important because the design covers service identity, remote execution, source repositories, credentials, approvals, artifacts, and multi-tenant data.

## Reporting a security issue

Do not publish exploit details, credentials, customer data, or sensitive repository content in a public issue.

Use GitHub's private vulnerability reporting for this repository when available. If that channel is unavailable, contact the repository owner privately through the contact method on the owner's GitHub profile, providing only enough public context to establish a private reporting channel.

Include the affected design or component, threat scenario, impact, prerequisites, and suggested mitigation. Maintainers will acknowledge receipt and coordinate disclosure after the issue is understood.

## Design expectations

Security-related changes should preserve these defaults:

- service-to-service authentication and tenant-scoped authorization;
- least privilege and explicit policy intersection;
- fail-closed approvals for ambiguous or high-risk actions;
- isolated, immutable-base workspaces;
- no secrets in prompts, session events, logs, or ordinary configuration;
- artifact hashing, scanning, and explicit write-back;
- durable audit records with stable correlation identifiers.

Upstream vulnerabilities in DeepSeek Harness or AgentCore should also be reported through the security process of the affected upstream project.
