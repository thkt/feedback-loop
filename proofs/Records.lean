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
