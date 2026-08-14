# Contributing to AI Team Hub

AI Team Hub is currently a design-stage project. Contributions should make the product boundary, integration contract, security model, or implementation path more precise and testable.

## Before contributing

1. Read the [product overview](docs/product-overview.md), [architecture](docs/architecture.md), and [roadmap](docs/roadmap.md).
2. Search existing issues and pull requests to avoid duplicate proposals.
3. For contract or trust-boundary changes, open an issue before preparing a large pull request.
4. Never include credentials, customer data, proprietary repositories, or generated execution artifacts.

## Design proposals

A useful proposal states:

- the user or operational problem;
- the affected trust boundary and authority owner;
- API, event, persistence, and compatibility impact;
- failure, cancellation, retry, and recovery behavior;
- security and multi-tenant implications;
- testable acceptance criteria;
- rollout and rollback considerations.

Use an Architecture Decision Record when a choice affects public contracts, data ownership, security boundaries, or more than one component.

## Pull requests

- Keep changes focused and update related links.
- Mark assumptions and unresolved decisions explicitly.
- Use Mermaid or text diagrams only when they clarify ownership or event flow.
- Check Markdown formatting, local links, and code fences before submission.
- Explain how the change fits the current roadmap phase.

By participating, you agree to follow the [Code of Conduct](CODE_OF_CONDUCT.md). Security-sensitive reports must follow [SECURITY.md](SECURITY.md).
