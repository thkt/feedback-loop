-- One key of the dependency cache. Payload is arbitrary, including an empty set of inputs.
namespace DependencyRecords

inductive State (α : Type)
  | running | skipped | excluded
  | passed (inputs : α)
  | failed (inputs : Option α)

def modules {α} : State α → Option α
  | .passed inputs => some inputs
  | .failed inputs => inputs
  | _ => none

def excluded {α} : State α → Bool
  | .excluded => true
  | _ => false

-- Before: write the ran map, then delete every key in the failed list.
def ran {α} (settled : Bool) (s : State α) : Option α :=
  if settled then modules s else none

def failed {α} (settled : Bool) (s : State α) : Bool :=
  (ran settled s).isNone && !excluded s

def twoPass {α β} (old : Option β) (encode : α → Option β) (settled : Bool) (s : State α) :=
  let written := match ran settled s with
    | none => old
    | some inputs => encode inputs
  if failed settled s then none else written

-- After: an absent update preserves the key. An update with no payload deletes it.
def update {α} (settled : Bool) (s : State α) : Option (Option α) :=
  if excluded s then none else some (if settled then modules s else none)

def onePass {α β} (old : Option β) (encode : α → Option β) (settled : Bool) (s : State α) :=
  match update settled s with
  | none => old
  | some payload => payload.bind encode

theorem write_delete_disjoint {α} (settled : Bool) (s : State α) (a : α)
    (written : ran settled s = some a) : failed settled s = false := by
  simp [failed, written]

theorem cache_eq {α β} (old : Option β) (encode : α → Option β) (settled : Bool) (s : State α) :
    onePass old encode settled s = twoPass old encode settled s := by
  cases settled <;> cases s <;> simp_all [onePass, twoPass, update, failed, ran, excluded, modules]
  rename_i payload
  cases payload <;> rfl

-- The same result holds for any number of keys, including unvisited ones.
theorem whole_cache_eq {Key α β : Type} (prior : Key → Option β) (states : Key → Option (State α))
    (encode : Key → α → Option β) (settled : Bool) :
    (fun k => (states k).elim (prior k) (onePass (prior k) (encode k) settled)) =
    (fun k => (states k).elim (prior k) (twoPass (prior k) (encode k) settled)) := by
  funext k
  cases states k <;> simp [cache_eq]

-- Counterexamples to two tempting simplifications of the save operation.
example : onePass (some 1) some false (.excluded : State Nat) = some 1 ∧
          onePass (some 1) some false (.running : State Nat) = none := by decide
example : onePass none some true (.failed (some 7)) = some 7 ∧
          onePass none some true (.failed (none : Option Nat)) = none := by decide

-- After the first batch, only excluded files can enter the supplement.
-- A failed supplement determines settlement for the entire run, including
-- files that passed earlier. Unselected files keep their original entry.
theorem after_supplement {α β} (old : Option β) (encode : α → Option β)
    (inputs : α) (usable : Bool) :
    onePass old encode usable (.passed inputs) = (if usable then encode inputs else none) ∧
    onePass old encode usable (.excluded : State α) = old ∧
    onePass old encode usable (.running : State α) = none ∧
    onePass old encode usable (.failed (some inputs)) = (if usable then encode inputs else none) := by
  cases usable <;> exact ⟨rfl, rfl, rfl, rfl⟩

-- Starting a batch marks its candidates as running. A usable report overwrites
-- those candidates. An unusable report leaves every start mark in place.
def overwrite {K α : Type} (group : K → Bool) (previous replacement : K → State α) :=
  fun key => if group key then replacement key else previous key

theorem supplemental_save {K α β : Type} (group : K → Bool) (first : K → State α)
    (report : Option (K → State α)) (prior : K → Option β) (encode : K → α → Option β) :
    let started := overwrite group first (fun _ => .running)
    let finished := report.elim started (overwrite group started)
    (fun k => onePass (prior k) (encode k) report.isSome (finished k)) =
    (fun k => if group k then
       report.bind (fun outcome => twoPass (prior k) (encode k) true (outcome k))
     else twoPass (prior k) (encode k) report.isSome (first k)) := by
  funext k
  cases report <;> cases h : group k <;> simp [overwrite, h, cache_eq] <;> rfl

end DependencyRecords

namespace DuringRun
inductive Hash
  | absentFromDiff | missingFile | digest (value : Nat)
  deriving DecidableEq

def observed : Hash → Bool
  | .absentFromDiff => false
  | _ => true

def existsOnDisk : Hash → Bool
  | .digest _ => true
  | _ => false

def oldMembership (a b : Hash) : Bool :=
  (observed a != observed b) || (existsOnDisk a != existsOnDisk b)

def newMembership (a b : Hash) : Bool :=
  decide (a ≠ b) && !(existsOnDisk a && existsOnDisk b)

theorem membership_eq (a b : Hash) : oldMembership a b = newMembership a b := by
  cases a <;> cases b <;> simp [oldMembership, newMembership, observed, existsOnDisk]

-- Old list keys included the immediate parent, even for '.' with no strict ancestors.
-- The new loop includes that parent in tree keys too, then visits the remaining ancestors.
theorem tree_keys_eq {Path : Type} (p self : Path) (strictAncestors : List Path) :
    (p = strictAncestors.head?.getD self ∨ p ∈ strictAncestors) ↔
      p ∈ (strictAncestors.head?.getD self :: strictAncestors.drop 1) := by
  cases strictAncestors <;> simp

end DuringRun

namespace OrderedCache

variable {K : Type} [DecidableEq K]

-- Map.set keeps the position of an existing key; Map.delete preserves the order of other keys.
def put (k : K) (ks : List K) := if k ∈ ks then ks else ks ++ [k]
def erase (k : K) (ks : List K) := ks.filter (· != k)

theorem erase_put (k j : K) (h : k ≠ j) (ks : List K) :
    erase k (put j ks) = put j (erase k ks) := by
  have hj : j ≠ k := Ne.symm h
  by_cases mem : j ∈ ks <;> simp [erase, put, mem, hj]

theorem erase_erase (k j : K) (ks : List K) :
    erase k (erase j ks) = erase j (erase k ks) := by
  induction ks with
  | nil => rfl
  | cons a rest ih =>
    by_cases h : a = k <;> by_cases g : a = j <;> simp_all [erase]

-- "removeRan" covers an input hash that could not be saved. "failed" was deleted
-- by the separate second loop in the original implementation.
inductive Action where | save | removeRan | failed
  deriving DecidableEq

def firstPass : Action → K → List K → List K
  | .save => put
  | .removeRan => erase
  | .failed => fun _ ks => ks

def writes (xs : List (K × Action)) (ks : List K) : List K :=
  xs.foldl (fun acc (k, a) => firstPass a k acc) ks

def deletions (xs : List (K × Action)) (ks : List K) : List K :=
  xs.foldl (fun acc (k, a) => if a == .failed then erase k acc else acc) ks

def once (xs : List (K × Action)) (ks : List K) : List K :=
  xs.foldl (fun acc (k, a) => if a == .save then put k acc else erase k acc) ks

theorem writes_erase (xs : List (K × Action)) (k : K) (ks : List K)
    (fresh : k ∉ xs.map Prod.fst) : writes xs (erase k ks) = erase k (writes xs ks) := by
  induction xs generalizing ks with
  | nil => rfl
  | cons x xs ih =>
    rcases x with ⟨j, a⟩
    simp only [List.map_cons, List.mem_cons, not_or] at fresh
    obtain ⟨different, absent⟩ := fresh
    cases a <;> simp only [writes, List.foldl_cons, firstPass]
    · rw [← erase_put k j different]
      exact ih (put j ks) absent
    · rw [erase_erase j k]
      exact ih (erase j ks) absent
    · exact ih ks absent

theorem same_serialized_key_order (xs : List (K × Action)) (ks : List K)
    (unique : (xs.map Prod.fst).Nodup) : once xs ks = deletions xs (writes xs ks) := by
  induction xs generalizing ks with
  | nil => rfl
  | cons x xs ih =>
    rcases x with ⟨k, a⟩
    simp only [List.map_cons, List.nodup_cons] at unique
    obtain ⟨fresh, distinct⟩ := unique
    cases a <;> simp only [once, writes, deletions, List.foldl_cons, firstPass] <;> dsimp
    · exact ih _ distinct
    · exact ih _ distinct
    · exact (ih _ distinct).trans (congrArg (deletions xs) (writes_erase xs k ks fresh))

end OrderedCache

namespace DependencyRecords

-- A single Boolean result cannot represent keep/drop/replace. Fix the prior value
-- at 1 and the observed input at 2, so the decoder cannot distinguish them by context.
theorem boolean_update_insufficient (decode : Bool → Option Nat) :
    ¬ ∃ keep drop put : Bool,
      decode keep = onePass (some 1) some true .excluded ∧
      decode drop = onePass (some 1) some true .skipped ∧
      decode put = onePass (some 1) some true (.passed 2) := by
  rintro ⟨a, b, c, ha, hb, hc⟩
  change decode a = some 1 at ha
  change decode b = none at hb
  change decode c = some 2 at hc
  cases a <;> cases b <;> cases c <;> grind

end DependencyRecords

namespace DependencyRecords

-- runBatch premarks every candidate for deletion. A validated success replaces
-- each premark, while every unsuccessful batch exits before reporting counts.
inductive FileUpdate (α : Type) where
  | keep | drop | replace (inputs : α)
  deriving DecidableEq

def compact {α} : State α → FileUpdate α
  | .excluded => .keep
  | .passed x | .failed (some x) => .replace x
  | _ => .drop

def emit {α} (settled : Bool) : FileUpdate α → Option (Option α)
  | .keep => none
  | .drop => some none
  | .replace x => some (if settled then some x else none)

theorem same_update {α} (settled : Bool) (s : State α) :
    emit settled (compact s) = update settled s := by
  cases s with
  | failed inputs => cases inputs <;> cases settled <;> rfl
  | _ => cases settled <;> rfl

theorem same_retry {α} (s : State α) :
    (match compact s with | .keep => true | _ => false) = excluded s := by
  cases s with
  | failed inputs => cases inputs <;> rfl
  | _ => rfl

def validAtSummary {α} : State α → Bool
  | .running | .failed _ => false
  | _ => true

def oldCounts {α} : State α → Nat × Nat
  | .passed _ => (1, 1)
  | .skipped => (1, 0)
  | _ => (0, 0)

def newCounts {α} : FileUpdate α → Nat × Nat
  | .replace _ => (1, 1)
  | .drop => (1, 0)
  | .keep => (0, 0)

def totals (xs : List (Nat × Nat)) :=
  xs.foldr (fun x n => (x.1 + n.1, x.2 + n.2)) (0, 0)

theorem summary_eq {α} (xs : List (State α)) (complete : ∀ x ∈ xs, validAtSummary x = true) :
    totals (xs.map (newCounts ∘ compact)) = totals (xs.map oldCounts) := by
  have perKey (s : State α) (h : validAtSummary s = true) :
      newCounts (compact s) = oldCounts s := by
    cases s <;> simp_all [validAtSummary, oldCounts, newCounts, compact]
  apply congrArg totals
  exact List.map_congr_left (fun x hx => perKey x (complete x hx))

example : let failed := State.failed (some 1)
          oldCounts failed ≠ newCounts (compact failed) := by decide

end DependencyRecords

namespace UpgradeSelection

-- Fix the same valid old snapshot and a change reaching just the first of two tests.
-- With no other reason for a full run, the basis match selects the related test.
-- A cache whose entries are all stale supplies a full-run reason.
def selected {α : Type} [DecidableEq α] (saved runtime : α) : List Bool :=
  if saved = runtime then [true] else [true, false]

theorem incompatible_on_old_snapshot {α : Type} [DecidableEq α] {old fresh : α} (h : old ≠ fresh) :
    selected old old ≠ selected old fresh := by simp [selected, h]

-- The unrelated test can change the externally observable success/failure result.
theorem exit_can_differ {α : Type} [DecidableEq α] {old fresh : α} (h : old ≠ fresh) :
    (selected old old).all id = true ∧ (selected old fresh).all id = false := by
  simp [selected, h]

end UpgradeSelection

namespace DependencyRecords

-- A successful JUnit batch either excludes the file from both sources or has
-- a non-failing reported result with a dependency record. A failed batch throws
-- before the success summary. The first batch covers all candidates.
def checkedSuccess {α : Type} : Option α → Option Bool → Option (State α)
  | none, none => some .excluded
  | some inputs, some passed => some (if passed then .passed inputs else .skipped)
  | _, _ => none

theorem checked_success_complete {α} {r : Option α} {j : Option Bool} {s : State α}
    (accepted : checkedSuccess r j = some s) : validAtSummary s = true := by
  cases r <;> cases j with
  | none => simp_all [checkedSuccess, validAtSummary] <;> subst s <;> rfl
  | some passed => cases passed <;> simp_all [checkedSuccess] <;> subst s <;> rfl

-- Overwriting any subset with a validated second batch preserves the condition
-- used by summary_eq, regardless of which files the supplemental run selects.
theorem supplemental_complete {K α : Type} (first next : K → State α) (again : K → Bool)
    (hFirst : ∀ k, validAtSummary (first k) = true)
    (hNext : ∀ k, again k = true → validAtSummary (next k) = true) (k : K) :
    validAtSummary (if again k then next k else first k) = true := by
  cases h : again k <;> simp [h, hFirst, hNext]

end DependencyRecords

namespace WorktreeSeed

-- When local records are valid, their map is the only candidate source.
-- An adopted key therefore already has exactly the value supplied by selection.
theorem reseed_local_value {K V : Type} (localMap adopted : K → Option V)
    (fromLocal : ∀ k v, adopted k = some v → localMap k = some v) :
    (fun k => (adopted k).or (localMap k)) = localMap := by
  funext k
  cases h : adopted k with
  | none => rfl
  | some v => exact (fromLocal k v h).symm

-- An unrequested key in a valid local record survives a save with no updates.
-- Keeping only accepted keys instead would discard it.
example : (none : Option Nat).or (some 7) ≠ none := by decide

end WorktreeSeed

namespace UpgradeSelection

-- Represent each ordered candidate by its saved runtime basis and recorded inputs.
-- The input predicate includes digest equality and the exception for a changed path.
def firstInputs {Basis Inputs : Type} [DecidableEq Basis] (runtime : Basis)
    (usable : Inputs → Bool) : List (Basis × Inputs) → Option Inputs
  | [] => none
  | (basis, inputs) :: rest =>
    if basis = runtime ∧ usable inputs then some inputs else firstInputs runtime usable rest

-- Recreating records may change their concrete hashes. What matters to selection
-- is which ones match this runtime, for every candidate in search order.
theorem warm_worktrees_select_same {A B Inputs : Type} [DecidableEq A] [DecidableEq B]
    (old : A) (fresh : B) (label : A → B) (usable : Inputs → Bool)
    (entries : List (A × Inputs))
    (basisMatch : ∀ a x, (a, x) ∈ entries → (label a = fresh ↔ a = old)) :
    firstInputs fresh usable (entries.map (fun (a, x) => (label a, x))) =
      firstInputs old usable entries := by
  induction entries with
  | nil => rfl
  | cons head rest ih =>
    obtain ⟨a, x⟩ := head
    have equalHere := basisMatch a x (by simp)
    have equalRest := ih (fun a x h => basisMatch a x (List.mem_cons_of_mem _ h))
    simp [firstInputs, equalHere, equalRest]

end UpgradeSelection

namespace RecordValidation

-- The original check stopped the entry on a failed read. The new per-path
-- check treats it as a mismatch. A changed path bypasses the read in both.
inductive Probe where
  | changed | equal | different | readError

def entryAccepts : List Probe → Bool
  | [] => true
  | .changed :: rest | .equal :: rest => entryAccepts rest
  | .different :: _ | .readError :: _ => false

def usableProbe : Probe → Bool
  | .changed | .equal => true
  | .different | .readError => false

theorem same_entry (xs : List Probe) : xs.all usableProbe = entryAccepts xs := by
  induction xs with
  | nil => rfl
  | cons x rest ih => cases x <;> simp [usableProbe, entryAccepts, ih]

-- Each save computes its replacement from the open-time seed. A failure
-- before replacement retains disk. A subsequent successful save ignores disk.
def finish (disk : α) : Option α → α := fun next => next.getD disk

theorem retry_after_write_failure (disk replacement : α) :
    finish (finish disk none) (some replacement) = finish disk (some replacement) := rfl

theorem last_replacement (disk first second : α) :
    finish (finish disk (some first)) (some second) = second := rfl

-- If two open sessions prepared different replacements from the same seed,
-- exchanging the two successful writes changes the final on-disk record.
theorem saves_commute_iff (disk first second : α) :
    finish (finish disk (some first)) (some second) =
    finish (finish disk (some second)) (some first) ↔ first = second := by
  change second = first ↔ first = second
  exact eq_comm

-- If two reachable histories project to the same static input but select
-- different tests, no selector that sees only the projection can implement both.
theorem history_needed {History Input Result : Type} (staticInput : History → Input)
    (selected : History → Result) (a b : History)
    (same : staticInput a = staticInput b) (different : selected a ≠ selected b) :
    ¬ ∃ f : Input → Result, ∀ h, f (staticInput h) = selected h := by
  rintro ⟨f, agrees⟩
  exact different ((agrees a).symm.trans ((congrArg f same).trans (agrees b)))

end RecordValidation

namespace WorktreeOrder

-- inputs are realpath results in Git order. A failed realpath contributes no path.
variable {Path : Type} [DecidableEq Path]

private def scan (seen : Path → Bool) : List (Option Path) → List Path
  | [] => []
  | none :: rest => scan seen rest
  | some p :: rest =>
    if seen p then scan seen rest
    else p :: scan (fun q => q == p || seen q) rest

-- Pre-seeding the seen set with the checkout is equivalent to deleting it
-- from an insertion-ordered set after scanning every resolved candidate.
theorem delete_checkout (top : Path) (seen : Path → Bool) (paths : List (Option Path)) :
    scan (fun q => q == top || seen q) paths = (scan seen paths).filter (· != top) := by
  induction paths generalizing seen with
  | nil => rfl
  | cons input rest ih =>
    cases input with
    | none => exact ih seen
    | some p =>
      by_cases localPath : p = top
      · subst p
        by_cases already : seen top <;> simp [scan, already, ih]
      · by_cases already : seen p
        · simp [scan, already, ih]
        · have commute : (fun q => q == p || (q == top || seen q)) =
                (fun q => q == top || (q == p || seen q)) := by
            funext q
            simp [Bool.or_left_comm]
          simp [scan, already, localPath, commute, ih]

end WorktreeOrder

namespace DirectoryIndex

-- Each real dirname chain ends at its fixed point. Absolute and relative roots
-- can coexist. A child here is a proper child in that chain.
inductive Dir where
  | root (name : String)
  | child (parent : Dir) (name : String)
  deriving DecidableEq

def chain : Dir → List Dir
  | .root n => [.root n]
  | .child p n => .child p n :: chain p

def fresh (seen : Dir → Bool) : Dir → List Dir
  | .root n => if seen (.root n) then [] else [.root n]
  | .child p n => if seen (.child p n) then [] else .child p n :: fresh seen p

def Closed (seen : Dir → Bool) := ∀ p q, seen p = true → q ∈ chain p → seen q = true

theorem suffix (p q r : Dir) (hq : q ∈ chain p) (hr : r ∈ chain q) : r ∈ chain p := by
  induction p with
  | root n =>
    have eq : q = .root n := by simpa [chain] using hq
    exact eq ▸ hr
  | child p n ih =>
    rcases List.mem_cons.mp hq with h | h
    · exact h ▸ hr
    · exact List.mem_cons_of_mem _ (ih h)

theorem same_marks (seen : Dir → Bool) (closed : Closed seen) (p q : Dir) :
    (seen q = true ∨ q ∈ fresh seen p) ↔ (seen q = true ∨ q ∈ chain p) := by
  induction p with
  | root n =>
    by_cases h : seen (.root n) = true
    · simp [fresh, chain, h]; rintro rfl; exact h
    · simp [fresh, chain, h]
  | child p n ih =>
    by_cases h : seen (.child p n) = true
    · simp only [fresh, h, ite_true, List.not_mem_nil, or_false]
      exact ⟨Or.inl, fun hq => hq.elim id (closed _ _ h)⟩
    · simp only [fresh, h, chain, List.mem_cons]
      grind

-- The next change can use the same pruning rule.
theorem next_closed (seen : Dir → Bool) (h : Closed seen) (p : Dir) :
    Closed (fun q => seen q || decide (q ∈ fresh seen p)) := by
  intro q r hq hr
  simp only [Bool.or_eq_true, decide_eq_true_eq] at hq ⊢
  apply (same_marks seen h p r).mpr
  rcases (same_marks seen h p q).mp hq with old | added
  · exact Or.inl (h q r old hr)
  · exact Or.inr (suffix p q r added hr)

end DirectoryIndex
