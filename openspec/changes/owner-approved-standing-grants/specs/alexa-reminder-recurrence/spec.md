# Spec Delta

## Purpose

Support bounded, typed Alexa-native repeating reminders and expose their repeat rules and reliably reported next scheduled time without simulating recurrence or fabricating future occurrences.

## ADDED Requirements

### Requirement: Native repeat schedules
The existing reminder-create tool SHALL support daily, weekdays and selected-weekday recurrence at an explicit local time and timezone. Alexa SHALL own recurrence after creation. Unsupported schedule forms SHALL be rejected without substituting one-time reminders or creating a server recreation loop.

#### Scenario: Supported native repeat rule
- **WHEN** an authorized reminder specifies a supported repeat pattern, eligible device, valid local time and timezone
- **THEN** one native recurring-reminder request is sent through the existing reminder creation path

#### Scenario: Unsupported pattern
- **WHEN** a caller requests an unsupported interval, empty selected-day set or arbitrary recurrence expression
- **THEN** creation is rejected without approval, fallback or dispatch

#### Scenario: Service restart
- **WHEN** the service restarts after native recurring creation
- **THEN** it does not generate replacement one-time reminders or replay the creation

### Requirement: One-time compatibility
Omitting recurrence SHALL preserve the existing one-time reminder contract and behavior. Recurrence SHALL be an additive optional field rather than a new endpoint or unrestricted Alexa command tool.

#### Scenario: Existing client creates a reminder
- **WHEN** a client uses the existing valid one-time input without recurrence
- **THEN** existing time validation, approval and one-time transport semantics remain unchanged

### Requirement: Explicit calendar interpretation
Recurring creation SHALL bind its starting date, local wall time, weekday rule and IANA timezone. Invalid, contradictory, nonexistent or ambiguous starting times SHALL fail existing strict scheduling validation. A recurring local time SHALL not silently become a fixed UTC interval.

#### Scenario: Weekly selected days
- **WHEN** a reminder selects valid weekdays with an unambiguous starting date and local time
- **THEN** its native schedule uses that weekday set and timezone rather than seven-day millisecond offsets

#### Scenario: Invalid or ambiguous start
- **WHEN** the starting local time is nonexistent, insufficiently disambiguated or incompatible with the requested repeat rule
- **THEN** no reminder is sent and the validation limitation is returned

### Requirement: Complete schedule authorization
Per-action approval SHALL bind the complete repeating schedule, label and exact target. Standing authorization SHALL additionally require the explicit recurrence permission on the current reminder grant. A schedule change SHALL invalidate an existing per-action approval.

#### Scenario: Schedule altered after approval
- **WHEN** the local time, timezone, starting date, pattern or weekday set changes after approval
- **THEN** that approval does not authorize the altered schedule

#### Scenario: Grant permits only one-time reminders
- **WHEN** the target is granted for reminder creation without recurrence permission
- **THEN** direct repeating creation requires ordinary approval and a proactive repeating copy is skipped

### Requirement: Proactive recurring time restriction
A proactive recurring copy SHALL use Asia/Jerusalem local scheduling and a wall time from 09:00 inclusive to before midnight for its repeated occurrences. Unsupported timezone or scheduling semantics SHALL result in a skip, not conversion to one-time creation or an approval prompt.

#### Scenario: Eligible repeating local time
- **WHEN** a proactive daily or weekday copy uses Asia/Jerusalem at 09:00 with matching recurrence permission
- **THEN** the repeating schedule satisfies the proactive time restriction

#### Scenario: Midnight or different recurrence timezone
- **WHEN** a proactive recurring copy uses midnight or another recurrence timezone
- **THEN** the copy is skipped without dispatch or approval rather than promising every future occurrence is within the permitted window

### Requirement: Read repeat rule and next scheduled instant
Authorized reminder reads SHALL return a normalized repeat rule and timezone. They SHALL return a source-provided next occurrence only when that field's semantics are demonstrated; otherwise it is explicitly unknown. Malformed, stale, conflicting or unrecognized recurrence data SHALL be unknown. `alarmTime`, `originalDate` and `originalTime` alone SHALL NOT establish the next occurrence. Existing read authorization, privacy and bounds SHALL remain in force.

#### Scenario: Recognized recurring reminder
- **WHEN** a bounded authorized read contains a recognized native rule and a validated source next scheduled time
- **THEN** the response reports the repeat rule, timezone, next instant and available freshness evidence without enumerating future occurrences

#### Scenario: Rule recognized but next time missing
- **WHEN** Alexa provides a repeat rule but no trustworthy next occurrence
- **THEN** the rule is returned and the next scheduled time is explicitly unknown, not computed from the rule

#### Scenario: Unrecognized or malformed recurrence
- **WHEN** schedule fields conflict or an unknown recurrence format is returned
- **THEN** the response reports schedule uncertainty without inventing daily recurrence or a next occurrence

#### Scenario: One-time reminder read
- **WHEN** a source reliably identifies a reminder as one-time
- **THEN** the response distinguishes no repeat rule from unknown recurrence data

### Requirement: Evidence-qualified recurrence support
Native recurrence SHALL retain experimental or unavailable status until corresponding contract and owner-approved live evidence exist. Transport acceptance SHALL not prove Alexa adopted the repeat rule, correct timezone or next occurrence.

#### Scenario: Native request acknowledged
- **WHEN** Alexa acknowledges a recurring request without independent matching readback
- **THEN** the result is accepted, not verified recurring behavior

#### Scenario: Unsupported native route or response
- **WHEN** no safe evidence-backed payload mapping exists or the request outcome is uncertain
- **THEN** the operation reports unavailable or unknown as applicable and is not retried or replaced with one-time reminders
