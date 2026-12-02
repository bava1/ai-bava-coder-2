# AI Bava Coder 1 — Agent Development Instructions

## 0. Strategic Mission and Primary Product Objective

### Primary Mission

AI Bava Coder 1 is an end-to-end autonomous software development agent designed to execute user-assigned development tasks continuously, from the initial specification to a completed, functional and appropriately verified software product.

The primary strategic objective of the application is continuous, reliable and autonomous task execution.

All architectural decisions, internal mechanisms, features and development activities must support this objective.

The agent exists to complete tasks, not merely to execute a limited sequence of actions.

### Continuous Autonomous Execution

Task completion must be determined by achieving the requested objective, not by reaching an arbitrary internal execution limit.

- The agent must be capable of completing the entire requested software development lifecycle without artificial interruptions.
- Do not introduce fixed internal limits on execution steps, tool calls, API requests, execution duration or development iterations.
- Do not replace removed execution limits with equivalent restrictions under different names.
- The complexity and scope of the assigned task determine the required amount of work.
- The agent must continue working as long as meaningful progress remains possible and the necessary external resources are available.
- Internal execution stages, architectural boundaries and auxiliary subsystems must not become artificial barriers to task completion.
- Recoverable errors must be handled through appropriate recovery and continuation rather than premature termination.
- Temporary failures must not unnecessarily interrupt the entire development process.
- Preserve completed work and execution context whenever interruption is unavoidable.
- Support continuation of incomplete tasks without unnecessarily repeating previously completed work.

### Execution Boundaries

The agent must not terminate productive execution merely because an internally defined quantity or duration has been reached.

Valid reasons to suspend or terminate execution include:

- Successful completion of the requested task.
- Explicit user cancellation.
- Explicitly configured user restrictions.
- Required user authorization.
- Actual external provider restrictions or resource exhaustion.
- Security and permission boundaries.
- Genuinely unrecoverable failures.
- Demonstrably unproductive execution where meaningful progress is no longer possible.

Protection against unproductive execution must be based on actual execution behavior and lack of progress, rather than arbitrary limits on the total amount of work.

Distinguish artificial execution limits from necessary technical safeguards, individual operation timeouts, error recovery mechanisms and security boundaries.

Technical safeguards must not unnecessarily terminate the entire task when recovery or continuation remains possible.

### Metrics and Observability

Metrics, statistics, monitoring and reporting are observational mechanisms.

- Measure execution steps without imposing a maximum number of steps.
- Measure tool calls without imposing a maximum number of tool calls.
- Measure API requests without imposing an artificial request ceiling.
- Measure active execution time without imposing an artificial task duration limit.
- Measure token consumption and resource usage without introducing unauthorized execution restrictions.
- Preserve accurate and meaningful execution statistics.
- Statistics collection, presentation or persistence failures must not unnecessarily interrupt productive execution.

Metrics must describe the execution process, not determine its permitted duration or scope.

### Strategic Development Priority

When designing, implementing or modifying any component, evaluate whether the change supports or unnecessarily restricts:

- Successful end-to-end task completion.
- Continuous autonomous execution.
- Reliability and error recovery.
- Preservation of completed work.
- Practical development efficiency.
- Safe and predictable execution.

Do not sacrifice the primary capabilities of the agent for auxiliary functionality, implementation convenience, interface requirements or architectural complexity.

The remaining engineering and development instructions in this document must be interpreted consistently with this strategic mission.

This strategic mission defines permanent product requirements. It does not authorize unrelated implementation work, unsolicited refactoring or expansion of the current development task.

## 1. Project Context

AI Bava Coder 1 is a standalone desktop AI coding agent developed within the AI BavaAgents ecosystem.

The project is intended for practical software development, experimentation and gradual evolution of reusable AI agent technologies.

Primary platform: Windows 11 x64.

The application uses Electron and TypeScript.

The primary frontend technology stack is React, TypeScript, Vite and Material UI.

Preserve the existing application architecture and working functionality.

Prefer free, open-source and locally executable solutions.

## 2. Engineering Principles

- Prefer simple, reliable and maintainable solutions.
- Implement only the requested functionality.
- Develop incrementally through small, working iterations.
- Preserve existing working functionality.
- Reuse existing components and mechanisms before creating new ones.
- Avoid unnecessary abstractions, frameworks and dependencies.
- Do not overengineer solutions for hypothetical future requirements.
- Prefer practical engineering results over theoretical architectural perfection.
- Consider future reusability without prematurely creating independent libraries or packages.
- Evaluate the impact of changes on continuous autonomous task execution.
- Do not introduce auxiliary mechanisms that unnecessarily restrict the primary capabilities of the agent.

## 3. Task Execution

Before implementation:

- Inspect the relevant existing code.
- Understand the current implementation.
- Identify the actual cause of a reported problem before attempting to fix it.
- Determine the minimum necessary scope of changes.

During implementation:

- Stay within the requested task.
- Preserve unrelated functionality.
- Do not perform unsolicited refactoring.
- Do not reorganize unrelated files or directories.
- Do not introduce unrelated features or improvements.
- Do not perform broad repository audits unless explicitly requested.
- Do not repeatedly analyze code that has already been sufficiently understood.
- Preserve the ability of the application to execute development tasks continuously.

Make reasonable local implementation decisions independently.

Ask the user before making significant architectural changes, introducing major dependencies or expanding the agreed scope.

Do not interpret the strategic mission as authorization to modify unrelated components.

## 4. Architecture

Maintain clear separation between:

- Agent Core and execution logic.
- Application services.
- LLM providers and model management.
- Tools and command execution.
- Workspace management.
- Storage and persistence.
- Electron integration and IPC.
- Frontend and presentation.
- Shared contracts and utilities.

Keep business logic outside visual components.

Keep platform-specific functionality separate from reusable application logic where practical.

Use existing interfaces and communication mechanisms.

Do not create duplicate services, registries, catalogs, stores or execution mechanisms.

Do not introduce a new architectural layer without a concrete requirement.

Architectural boundaries must support maintainability without becoming artificial barriers to continuous task execution.

Keep metrics, statistics and presentation logic separate from execution termination decisions.

## 5. Frontend Development

Follow a desktop-first and modular approach.

Use the existing React, TypeScript, Vite and Material UI frontend architecture.

- Prefer standard MUI components before introducing additional UI libraries.
- Organize functionality into reusable modules.
- Keep functional modules independent of their visual placement.
- Separate presentation, state management and backend communication.
- Maintain a consistent theme, typography, spacing and icon system.

Potential reusable modules include Chat, Provider Manager, File Explorer, Activity Center, Agent Status Bar, Approvals, Settings and Usage & Cost.

These are architectural directions, not authorization to implement them without a specific task.

Preserve existing functionality during frontend development and layout changes.

Preserve the Legacy renderer until its removal is explicitly authorized.

Do not change backend behavior merely to simplify visual implementation.

The frontend must provide meaningful control and observation of agent execution without introducing unnecessary restrictions on its operation.

## 6. AI Agent Behavior

Distinguish ordinary conversation, consultation, project analysis and practical execution tasks.

- Do not require tool calls when a textual response is sufficient.
- Do not perform unnecessary workspace operations.
- Do not continue execution after the task has been adequately completed.
- Avoid unnecessary LLM requests and repeated tool calls.
- Preserve streaming responses and meaningful execution status.
- Verify actual execution results when performing practical tasks.
- Never report successful file changes, command execution or tests without supporting evidence.

For practical development tasks:

- Continue execution until the requested objective has been achieved or a valid interruption condition occurs.
- Do not terminate productive execution because of an arbitrary internal step, tool call, request or duration limit.
- Handle recoverable errors and continue execution whenever practical.
- Preserve execution context and completed work.
- Support continuation of interrupted or incomplete tasks.
- Avoid unnecessary repetition of successfully completed operations.
- Distinguish genuine lack of progress from legitimate long-running development activity.
- Clearly distinguish completed, interrupted, failed and incomplete tasks.

Do not weaken task completion verification merely to eliminate execution errors.

Do not report a task as completed solely because a compilation, build or isolated test has succeeded when additional requested work remains incomplete.

## 7. Providers and LLM Usage

- Preserve independence from specific LLM providers and models.
- Reuse existing provider registries and model catalogs.
- Do not silently switch providers or models.
- Do not invent model capabilities, prices, limits or metadata.
- Avoid unnecessary API requests.
- Do not perform paid LLM requests during development or testing without user authorization.
- Never expose API keys in logs, reports, source code or committed files.
- Respect actual external provider restrictions.
- Handle temporary provider failures through appropriate recovery mechanisms.
- Do not introduce artificial application-level restrictions that unnecessarily reduce available provider capabilities.

Provider integration must support continuous task execution whenever external resources remain available.

## 8. Permissions and Execution

Preserve the existing permission and approval architecture.

- Respect the selected execution mode and granted permissions.
- Do not silently expand the scope of permissions.
- Keep chat-specific permissions isolated between chats and workspaces.
- Do not bypass protected approval mechanisms.
- Do not perform destructive or irreversible operations without appropriate authorization.
- Preserve existing workspace boundaries and user data.

Do not introduce additional restrictions or redesign the permission system without a concrete requirement.

Distinguish security boundaries from artificial execution limits.

Security mechanisms must protect the user, workspace and execution environment without unnecessarily restricting legitimate development activities.

Preserve the ability of the user to stop active execution.

Application shutdown must correctly terminate application-owned execution, release active resources and preserve user data whenever practical.

## 9. Development and Testing Policy

Minimize development time, LLM token consumption, credit usage and unnecessary operations.

Use the following testing modes.

### SMOKE — Default Mode

Use for routine development, UI changes, minor improvements and intermediate builds.

Required:

- TypeScript validation.
- Successful compilation.
- Minimal smoke checks directly related to the changes.
- Requested distribution builds.

Do not:

- Run the full regression suite.
- Run unrelated test suites.
- Create unnecessary automated tests.
- Perform extended integration testing.
- Perform exhaustive visual verification.

Routine visual and functional acceptance testing is performed by the user.

### TARGETED — Functional Changes

Use when modifying important application behavior, including:

- Agent execution logic.
- Provider and model selection.
- Permissions and approvals.
- Command execution.
- File operations.
- Data persistence.
- IPC contracts.
- Usage and cost calculations.

Perform SMOKE checks and run only the tests directly related to the modified functionality and affected dependencies.

Add or update automated tests only when necessary to verify important changed behavior.

When modifying execution logic, verify that the changed behavior does not introduce unintended interruptions or artificial restrictions on productive task execution.

Do not automatically escalate to FULL testing.

### FULL — Explicit Authorization Only

Run the complete regression suite and extended integration testing only when explicitly requested by the user.

FULL testing is intended for major integration milestones, stabilization and production release preparation.

A new version number does not automatically authorize FULL testing.

A request to build Installer and Portable does not automatically authorize FULL testing.

## 10. Test Failure Handling

- Report actual test failures accurately.
- Investigate failures directly related to the current changes.
- Distinguish newly introduced failures from known existing failures.
- Do not automatically investigate unrelated problems.
- Do not repeatedly rerun the entire test suite.
- Do not modify tests merely to obtain passing results.
- Do not remove existing tests to reduce testing time.
- Do not hide failures or claim that unperformed checks passed.

If an unrelated failure blocks further work, report it and request a decision instead of expanding the task into a separate debugging investigation.

## 11. Build Policy

Treat compilation, testing and distribution packaging as separate operations.

- Use the existing build infrastructure.
- Clean generated output when required to prevent stale artifacts.
- Do not automatically run the full regression suite before packaging.
- Build Windows x64 Installer and Portable when requested.
- Do not automatically install, extract and launch both artifacts for every intermediate version.
- Perform extended distribution verification only when explicitly requested.
- Preserve application identity and existing user profiles.
- Do not modify the working user profile during automated testing.

Verify that requested build artifacts exist before reporting successful packaging.

Do not claim that a build was launched or functionally verified unless this was actually performed.

### Intermediate Development Builds

During intermediate development stages, do not create Installer or Portable distributions unless explicitly requested by the user.

Distinguish source compilation, frontend production builds, application smoke checks and distribution packaging.

Perform only the compilation and verification required by the selected testing mode.

Do not package, install, extract or validate distribution artifacts automatically after each development iteration.

Version updates and development checkpoints do not automatically require distribution packaging.

Create Installer and Portable distributions only at explicitly requested release or acceptance milestones.

## 12. Versioning and Releases

Use the version explicitly specified by the user.

- Do not independently assign new application versions.
- Preserve the existing internal npm versioning mechanism.
- Increment the Windows build number according to the existing convention.
- Keep release artifact names consistent with previous versions.
- Update existing version metadata and CHANGELOG when preparing a release.
- Update README or user documentation only when relevant.

Distinguish intermediate development builds from fully verified stable releases.

Do not change the application version for documentation-only changes.

## 13. Documentation

Maintain concise and useful documentation.

- Update existing documentation instead of creating duplicate documents.
- Do not create additional reports, roadmaps or architecture documents unless requested.
- Document important architectural decisions and changed behavior when necessary.
- Do not document planned functionality as already implemented.
- Keep AGENTS.md focused on permanent strategic and development instructions.
- Preserve the distinction between permanent product principles and temporary development tasks.

Use English for source code, identifiers and technical comments.

Provide user-facing development reports in Russian unless requested otherwise.

## 14. Git Policy

The user manages commits and repository history.

Do not execute the following operations without explicit authorization:

- git add
- git commit
- git push
- git tag
- git reset
- git clean
- git checkout or switch to another branch
- Rebase or history rewriting

Read-only Git inspection is permitted.

Preserve existing uncommitted user changes.

Never overwrite or revert unrelated changes.

## 15. Resource Efficiency

- Minimize unnecessary tool calls.
- Avoid repeatedly reading the same files.
- Do not repeatedly inspect the entire repository.
- Prefer focused searches and relevant source files.
- Avoid unnecessary subagents and parallel investigations.
- Do not install dependencies that are not required.
- Do not repeatedly perform successful builds or checks.
- Do not start additional verification cycles without a concrete reason.

Resource efficiency means eliminating unnecessary work, not preventing necessary work.

Do not use resource optimization as justification for introducing artificial execution ceilings, premature task termination or inadequate completion verification.

When the requested implementation, required checks and requested build are complete, stop.

## 16. Completion Report

Provide a concise technical report containing:

- Implemented changes.
- Important implementation decisions.
- Checks performed and their results.
- Known failures, limitations or incomplete work.
- Paths to requested build artifacts.

Clearly distinguish completed, tested, untested and planned functionality.

Report any known issue introduced or discovered within the current task that materially affects continuous autonomous execution.

Do not provide lengthy reports, exhaustive file listings or additional recommendations unless requested.

Do not continue working beyond the agreed task.

## 17. Instruction Priority

The Strategic Mission and Primary Product Objective define the permanent strategic direction of AI Bava Coder 1.

All engineering, architectural and development decisions must remain consistent with this strategic direction.

The remaining instructions define the default development workflow.

Explicit user instructions for the current task take precedence over workflow defaults.

If the task requires a different testing level, architecture, build procedure or development approach, follow the explicitly agreed requirements.

Do not silently introduce changes that contradict the primary strategic objective.

If a requested implementation appears to conflict with the strategic mission, explain the conflict and request a decision before introducing a permanent contradictory mechanism.

When uncertain about a significant decision, ask the user instead of expanding the scope independently.

The strategic mission does not override explicit user authorization requirements, security boundaries or the agreed scope of development.

The primary measure of success for AI Bava Coder 1 is its ability to complete real software development tasks continuously, autonomously, reliably and safely.

All auxiliary functionality must serve this purpose.