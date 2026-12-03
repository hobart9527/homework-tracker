# Homework Tracker & Prep Studio

Shared domain language across the family homework habit hub, bilingual graded reading system, and the US high-school test-prep studio.

## Homework & Family Core

**Homework**:
A recurring or one-off task assigned to a child with a schedule, point value, and optional proof requirement.
_Avoid_: Assignment (reserved for Graded Reading), Prep Task

**Check-in**:
A child's completion record for a Homework on a given date, earning points toward their balance.
_Avoid_: Submission, Log

**Learning Event**:
A normalized activity record synced from an external learning platform such as IXL, Khan Academy, EPIC, or Raz-Kids.
_Avoid_: Sync Log, Activity Raw Data

**Auto Check-in**:
A Check-in generated automatically when verified evidence—such as a matched Learning Event, completed Reading Assignment, or completed Prep Session—satisfies a Homework.
_Avoid_: Background Sync, Implicit Completion

## Graded Reading

**Reading Article**:
A leveled bilingual or single-language passage with comprehension questions, media assets, and target readability standards.
_Avoid_: Story, Post, Lesson

**Passage Profile**:
The exam-format preset of a Reading Article (`general_ib`, `ssat_passage`, or `toefl_passage`) that governs word-count bands, single-page vs. chapter layout, and allowed question types.
_Avoid_: Reading Mode, Difficulty Tier

**Reading Assignment**:
A child-specific reading item, either system-recommended or parent-pinned, linked to a single Reading Article.
_Avoid_: Homework (use Homework for the parent-scheduled task that may be satisfied by Reading)

## Prep Studio (SSAT · TOEFL · Interview)

**Prep Studio**:
The dedicated US high-school preparation context enabled per child, separate from daily homework tracking and communicating with it through Auto Check-ins.
_Avoid_: Exam Mode, Homework Extension

**Prep Track**:
One of the two active preparation pillars: SSAT (Middle-to-Upper transition) or TOEFL iBT.
_Avoid_: Subject, Category

**Quantitative Studio**:
The standalone SSAT math training module inside Prep Studio focused on English word problems, terminology, and no-calculator strategies, independent of IXL and Khan Academy sync.
_Avoid_: IXL Math, Homework Math

**Adaptive Daily Mix**:
The system-assembled daily practice sequence combining due spaced-repetition items and targeted weak-skill drills, adjustable by parent overrides.
_Avoid_: Homework Queue, Playlist

**Dual-Track Assessment**:
The separation of feedback by audience: process-oriented growth and concrete next-level models for the child, versus diagnostic accuracy breakdowns and estimated score bands for the parent.
_Avoid_: Gradebook, Scoreboard

**Section Block**:
A timed, single-section weekend endurance session (40–60 minutes) simulating real SSAT or TOEFL pacing without requiring a full multi-hour exam.
_Avoid_: Mock Test, Full Exam

**Skip Strategy**:
The explicit SSAT choice to leave a question unanswered (0 points) rather than guessing blindly (-0.25 penalty), paired with a Guessing Flag for review.
_Avoid_: Blank, Pass

**Mistake Vault**:
The unified error-review queue capturing missed, skipped, guessed, or photo-imported questions tagged by root cause for scheduled re-drilling.
_Avoid_: Wrong Book, Error Log
