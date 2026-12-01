-- Check with: lean +leanprover/lean4:v4.36.0 proofs/Selection.lean
-- One test at a time. none is a missing dependency record, some [] an empty record.
-- explicit lists the changed inputs that target this test, including the test itself.
namespace BunSelection

variable {Path : Type}

def augmented (prior : Option (List Path)) : List Path → Option (List Path)
  | [] => prior
  | p :: ps => augmented (some (p :: prior.getD [])) ps

theorem missing_iff (prior : Option (List Path)) (explicit : List Path) :
    augmented prior explicit = none ↔ prior = none ∧ explicit = [] := by
  induction explicit generalizing prior with
  | nil => simp [augmented]
  | cons p ps ih => simp [augmented, ih]

theorem reaches_iff (prior : Option (List Path)) (explicit : List Path) (p : Path) :
    p ∈ (augmented prior explicit).getD [] ↔ p ∈ prior.getD [] ∨ p ∈ explicit := by
  induction explicit generalizing prior with
  | nil => simp [augmented]
  | cons x xs ih =>
    rw [augmented, ih]
    simp [or_comm, or_left_comm, or_assoc]

-- selectQuality adds explicit edges a second time in the original.
theorem combined_reach_iff (prior : Option (List Path)) (explicit : List Path) (p : Path) :
    (p ∈ explicit ∨ p ∈ (augmented prior explicit).getD []) ↔
    (p ∈ explicit ∨ p ∈ prior.getD []) := by
  rw [reaches_iff]
  simp [or_comm]

-- For both runners, an ignored path with declared=true has no explicit targets.
-- Combining direct and runner edges before computing the warning is unobservable.
theorem warning_iff (ignored declared direct runner : Prop) (h : declared → ¬direct) :
    (ignored ∧ (¬declared ∨ runner)) ↔ (ignored ∧ (¬declared ∨ direct ∨ runner)) := by
  grind

end BunSelection

namespace BunBatch

-- Absence, explicit failures, and the two flags read from a validated JUnit result.
inductive Result where
  | absent | failed | completed (hasPass hasSkip : Bool)

inductive State where
  | excluded | failed | passed | skipped
  deriving DecidableEq

-- Successful batches have equal record/report domains. readBunReport rejects any
-- failure and rejects positive skipped counts when allowSkipped is false.
def validSuccess (loaded allowSkip : Bool) : Result → Bool
  | .absent => !loaded
  | .failed => false
  | .completed _ skip => loaded && (allowSkip || !skip)

def originalSuccess : Result → State
  | .absent => .excluded
  | .failed => .failed
  | .completed pass _ => if pass then .passed else .skipped

def sharedState (loaded allowSkip : Bool) (r : Result) : State :=
  if !loaded then .excluded else match r with
    | .completed pass skip => if pass && (allowSkip || !skip) then .passed else .skipped
    | _ => .failed

theorem success_state_eq (loaded allowSkip : Bool) (r : Result)
    (h : validSuccess loaded allowSkip r = true) :
    sharedState loaded allowSkip r = originalSuccess r := by
  cases r with
  | completed pass skip =>
    cases loaded <;> cases allowSkip <;> cases pass <;> cases skip <;> simp_all [validSuccess, sharedState, originalSuccess]
  | absent => cases loaded <;> simp_all [validSuccess, sharedState, originalSuccess]
  | failed => simp [validSuccess] at h

end BunBatch

namespace UnreachedReason

inductive Reason where
  | assurance | ignored | mutantsRecord | assuranceReach | verified | untracked | unreached
  deriving DecidableEq

structure Flags where
  mapped : Bool
  assuranceFile : Bool
  declared : Bool
  mutantsRecord : Bool
  reachesAssurance : Bool
  verified : Bool
  untracked : Bool

def declaredReason (f : Flags) : Reason := if f.mutantsRecord then .mutantsRecord else .ignored

def original (f : Flags) : Reason :=
  let first : Reason :=
    if !f.mapped && f.assuranceFile then .assurance
    else if f.declared then declaredReason f
    else if !f.mapped && f.reachesAssurance then .assuranceReach else .unreached
  if first != .unreached then first
  else if f.verified then .verified else if f.untracked then .untracked else .unreached

def current (f : Flags) : Reason :=
  if !f.mapped && f.assuranceFile then .assurance
  else if f.declared then declaredReason f
  else if !f.mapped && f.reachesAssurance then .assuranceReach
  else if f.verified then .verified else if f.untracked then .untracked else .unreached

theorem priorities_eq (f : Flags) : current f = original f := by
  rcases f with ⟨m, a, d, r, reach, v, u⟩
  cases m <;> cases a <;> cases d <;> cases r <;> cases reach <;> simp [original, current, declaredReason]

end UnreachedReason

namespace FullRunInputs

structure Change where
  target : Bool
  global : Bool
  ignoredOrRecord : Bool
  missing : Bool
  verified : Bool

inductive Bucket where
  | declared | input | deleted | other
  deriving DecidableEq

def declared (c : Change) := !c.target && !c.global && c.ignoredOrRecord
def input (c : Change) := c.global && !c.verified
def deleted (vitest : Bool) (c : Change) :=
  vitest && !c.global && !declared c && c.missing && !c.verified

def classify (vitest : Bool) (c : Change) : Bucket :=
  if c.global then (if c.verified then .other else .input)
  else if !c.target && c.ignoredOrRecord then .declared
  else if vitest && c.missing && !c.verified then .deleted
  else .other

theorem buckets (v : Bool) (c : Change) :
    ((classify v c == .declared) = declared c) ∧
    ((classify v c == .input) = input c) ∧
    ((classify v c == .deleted) = deleted v c) := by
  rcases c with ⟨t,g,i,m,h⟩
  cases v <;> cases t <;> cases g <;> cases i <;> cases m <;> cases h <;> decide

-- The three filters model the previous traversals. Equality of lists preserves
-- the order and multiplicity used in full-run diagnostics.
theorem same_lists (v : Bool) (xs : List Change) :
    xs.filter (fun c => classify v c == .declared) = xs.filter declared ∧
    xs.filter (fun c => classify v c == .input) = xs.filter input ∧
    xs.filter (fun c => classify v c == .deleted) = xs.filter (deleted v) := by
  simp only [(buckets v _).1, (buckets v _).2.1, (buckets v _).2.2, and_self]

end FullRunInputs

namespace BatchDomains

-- Candidate and record maps each have unique keys. Equal cardinality lets both
-- success and failure validation check inclusion in the same direction.
theorem reverse_subset {xs ys : List α} (hx : xs.Nodup)
    (size : xs.length = ys.length) (sub : xs ⊆ ys) : ys ⊆ xs := by
  intro y hy
  apply Classical.byContradiction
  intro miss
  have unique : (y :: xs).Nodup := List.nodup_cons.mpr ⟨miss, hx⟩
  have included : y :: xs ⊆ ys := by
    intro z hz
    rcases List.mem_cons.mp hz with h | h
    · exact h ▸ hy
    · exact sub h
  have := unique.length_le_of_subset included
  simp [size] at this
  omega

theorem either_direction {xs ys : List α} (hx : xs.Nodup) (hy : ys.Nodup)
    (size : xs.length = ys.length) : xs ⊆ ys ↔ ys ⊆ xs :=
  ⟨reverse_subset hx size, reverse_subset hy size.symm⟩

inductive Decision where | accept | discard | mismatched | incomplete
  deriving DecidableEq

private def original [DecidableEq α] (reported recorded : List α)
    (success complete hasFailure : Bool) : Decision :=
  if success then
    if recorded.length = reported.length ∧ recorded ⊆ reported then
      if complete then .accept else .incomplete
    else .mismatched
  else if hasFailure ∧ reported ⊆ recorded ∧ complete then .accept else .discard

private def grouped [DecidableEq α] (reported recorded : List α)
    (success complete hasFailure : Bool) : Decision :=
  if success then
    if reported ⊆ recorded ∧ recorded.length = reported.length then
      if complete then .accept else .incomplete
    else .mismatched
  else if reported ⊆ recorded ∧ complete ∧ hasFailure then .accept else .discard

theorem same_batch_decision [DecidableEq α] (reported recorded : List α)
    (hr : reported.Nodup) (hl : recorded.Nodup) (success complete hasFailure : Bool) :
    original reported recorded success complete hasFailure =
      grouped reported recorded success complete hasFailure := by
  have domains : (recorded.length = reported.length ∧ recorded ⊆ reported) ↔
      (reported ⊆ recorded ∧ recorded.length = reported.length) := by
    constructor
    · rintro ⟨size, sub⟩
      exact ⟨(either_direction hl hr size).mp sub, size⟩
    · rintro ⟨sub, size⟩
      exact ⟨size, (either_direction hl hr size).mpr sub⟩
  cases success <;> simp [original, grouped, domains, and_assoc, and_left_comm, and_comm]

-- With a partial run a recorder-only key is acceptable only on the failure path.
example : grouped [1] [1, 2] false true true = .accept ∧
          grouped [1] [1, 2] true true false = .mismatched := by decide

end BatchDomains

namespace AssuranceEvidence

-- A recorded hit is conclusive. Otherwise retain the graph until the control
-- query identifies the tests Vitest returns even for an unrelated input.
inductive Evidence (α : Type) where | recorded | graph (files : List α)

def store (graph saved : List α) : Evidence α :=
  if saved.isEmpty then .graph graph else .recorded

def accepts (usable : α → Bool) : Evidence α → Bool
  | .recorded => true
  | .graph files => files.any usable

theorem equivalent (graph saved : List α) (usable : α → Bool) :
    accepts usable (store graph saved) = (!saved.isEmpty || graph.any usable) := by
  cases saved <;> simp [store, accepts]

-- Identical distinct target sets do not imply identical assurance decisions.
example : accepts (fun _ => false) (store [1] []) = false ∧
          accepts (fun _ => false) (store [] [1]) = true := by decide

end AssuranceEvidence

namespace ReachQuery

-- none skips the query. A completed query supplies internally reached, unrecorded,
-- and outside tests. The latter two lists contribute tests without explaining a path.
structure Evidence (α : Type) where
  inside : List α
  unrecorded : List α
  outside : List α

def original [DecidableEq α] (quality direct : List α) (r : Option (Evidence α)) :=
  let always := r.elim [] (fun e => e.unrecorded ++ e.outside)
  let picked := always ++ (direct ++ r.elim [] Evidence.inside)
  (quality.filter (fun t => picked.contains t), r.any (fun e => e.unrecorded.isEmpty))

def grouped [DecidableEq α] (quality direct : List α) (r : Option (Evidence α)) :=
  let unknown := r.elim [] Evidence.unrecorded
  let outside := r.elim [] Evidence.outside
  let inside := r.elim [] Evidence.inside
  (quality.filter (fun t => (unknown ++ outside ++ direct ++ inside).contains t),
   r.isSome && unknown.isEmpty)

theorem preserves_order_and_confirmation [DecidableEq α] (quality direct : List α)
    (r : Option (Evidence α)) : original quality direct r = grouped quality direct r := by
  cases r <;> simp [original, grouped, Option.elim, List.append_assoc]

-- Identical selected tests can require different advice about an untracked path.
example : grouped [1] [] (some ⟨[], [1], []⟩) = ([1], false) ∧
          grouped [1] [] (some ⟨[], [], [1]⟩) = ([1], true) ∧
          grouped [1] [] none = ([], false) ∧
          grouped [1] [] (some ⟨[], [], []⟩) = ([], true) := by decide

end ReachQuery

namespace TransposeReads

-- A row of the old table filters the ordered quality list for one path.
-- The new traversal appends the file to every changed path in its input set.
def column [DecidableEq P] (p : P) (changes : List P) (reads : T → List P) :
    List T → List T
  | [] => []
  | t :: ts =>
    if p ∈ changes ∧ p ∈ reads t then t :: column p changes reads ts
    else column p changes reads ts

theorem identical_row [DecidableEq P] (p : P) (changes : List P) (asked : p ∈ changes)
    (reads : T → List P) (quality : List T) :
    column p changes reads quality = quality.filter (fun t => decide (p ∈ reads t)) := by
  induction quality with
  | nil => rfl
  | cons t ts ih =>
    by_cases hit : p ∈ reads t <;> simp [column, asked, hit, ih]

end TransposeReads

namespace RequestedWarnings

-- Classifying a new path after a query and replaying the original query are
-- different operations. The warning pass is over the ordered request list.
def warnings (used : α → Bool) (requested : List α) := requested.filter used

theorem reread_after_append (used : α → Bool) (requested later : List α) :
    warnings used (requested ++ later) = warnings used requested ++ warnings used later := by
  simp [warnings]

example : warnings (· == "late") ["first"] = [] ∧
          warnings (· == "late") ["first", "late"] = ["late"] := by decide

end RequestedWarnings

namespace ReachQuery

-- A provider may supply its own unconditional selection. This is how Vitest
-- includes outside tests. The Bun provider can omit it altogether.
theorem explicit_always (unrecorded supplied : List α) :
    (some supplied).getD unrecorded = supplied := rfl

theorem omit_bun_always (unrecorded : List α) :
    (none : Option (List α)).getD unrecorded = unrecorded ++ [] := by simp

end ReachQuery

namespace TransposeReads

-- For built-in sets/maps, intersection iterates the smaller key collection.
-- Count only the keys inspected to find memberships, excluding output writes.
theorem intersection_visits (changes : Nat) (recordSizes : List Nat) :
    (recordSizes.map (min changes)).sum ≤ recordSizes.length * changes := by
  induction recordSizes with
  | nil => simp
  | cons size sizes ih =>
    simp only [List.map_cons, List.sum_cons, List.length_cons, Nat.succ_mul]
    have bound : min changes size ≤ changes := Nat.min_le_left ..
    omega

end TransposeReads
