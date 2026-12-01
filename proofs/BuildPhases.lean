namespace BuildPhases

-- Only the installed copy can observe a source edit between the two reads.
theorem one_read_equivalent_iff (installed : S → I) (early late : S) :
    (early, installed early) = (early, installed late) ↔ installed early = installed late := by simp

-- A bundle enters the same root in both calls, but saves the cwd of its own caller.
inductive CallEvent where | enterA | leaveA | enterB | leaveB
structure Directory where
  cwd : Nat
  savedA : Nat
  savedB : Nat

def step (root : Nat) (s : Directory) : CallEvent → Directory
  | .enterA => { s with savedA := s.cwd, cwd := root }
  | .enterB => { s with savedB := s.cwd, cwd := root }
  | .leaveA => { s with cwd := s.savedA }
  | .leaveB => { s with cwd := s.savedB }

inductive Schedule where | serialAB | serialBA | nestedAB | nestedBA | crossingAB | crossingBA
open CallEvent in
def Schedule.events : Schedule → List CallEvent
  | .serialAB => [enterA, leaveA, enterB, leaveB]
  | .serialBA => [enterB, leaveB, enterA, leaveA]
  | .nestedAB => [enterA, enterB, leaveB, leaveA]
  | .nestedBA => [enterB, enterA, leaveA, leaveB]
  | .crossingAB => [enterA, enterB, leaveA, leaveB]
  | .crossingBA => [enterB, enterA, leaveB, leaveA]

theorem final_directory (root initial : Nat) (schedule : Schedule) :
    (schedule.events.foldl (step root) ⟨initial, 0, 0⟩).cwd =
      match schedule with
      | .crossingAB | .crossingBA => root
      | _ => initial := by cases schedule <;> rfl

-- A child start, finish or failure has no parent cwd assignment.
-- The caller can still change its own directory between any two child events.
inductive IsolatedEvent where | child (event : CallEvent) | changeCaller (to_ : Nat)

def callerStep (cwd : Nat) : IsolatedEvent → Nat
  | .child _ => cwd
  | .changeCaller dest => dest

theorem child_events_preserve_caller_changes (cwd : Nat) (events : List IsolatedEvent) :
    events.foldl callerStep cwd =
      (events.filterMap (fun e => match e with
        | .child _ => none | .changeCaller dest => some dest)).foldl (fun _ dest => dest) cwd := by
  induction events generalizing cwd with
  | nil => rfl
  | cons head tail ih => cases head <;> simp [List.filterMap, callerStep, ih]

-- Surplus files can be handled in one traversal per directory.
inductive Action where | keep | report | remove deriving DecidableEq
def original (isRef known check : Bool) : Action :=
  if isRef then
    if known then .keep else if check then .report else .remove
  else if known then .keep else .report

def grouped (isRef known check : Bool) : Action :=
  if known then .keep else if check || !isRef then .report else .remove

theorem same_action (isRef known check : Bool) :
    original isRef known check = grouped isRef known check := by
  cases isRef <;> cases known <;> cases check <;> rfl

end BuildPhases

namespace BuildPhases
-- A failure from the compiler bypasses the formatter for every possible diagnostic.
-- The optional render failure is a distinct stage.
theorem preserve_compile_error (e : E) (render : A → Except E B) :
    (Except.bind (.error e) render) = (.error e : Except E B) := rfl

-- Replacing a validate-as-you-go parser with just its last occurrence
-- loses the earliest bad occurrence, even if a later option has a valid value.
def parseOccurrences : List (Except E V) → Option V → Except E (Option V)
  | [], previous => .ok previous
  | .error e :: _, _ => .error e
  | .ok v :: rest, _ => parseOccurrences rest (some v)

theorem first_invalid (valid : List V) (e : E) (tail : List (Except E V)) (prior : Option V) :
    parseOccurrences (valid.map Except.ok ++ .error e :: tail) prior = .error e := by
  induction valid generalizing prior with
  | nil => rfl
  | cons x xs ih => exact ih (some x)

end BuildPhases
