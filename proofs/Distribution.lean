namespace Distribution

abbrev Bytes := List UInt8

-- A release test can read the whole installed file. This uses no assumption about SHA-256.
theorem all_byte_observers_agree (old current : Bytes) :
    (∀ test : Bytes → Bool, test old = test current) ↔ old = current := by
  constructor
  · intro agree
    have observation := agree (fun bytes => decide (old = bytes))
    simpa using observation
  · rintro rfl test
    rfl

inductive Phase where
  | record | release

def accepts (digest : Bytes → Bytes) (expected actual : Bytes) : Phase → Bool
  | .record => true
  | .release => decide (digest actual = expected)

-- Each version is verified with the digest fixed for its own release.
theorem versioned_release_pins (digest : Bytes → Bytes) (old candidate : Bytes)
    (different : digest old ≠ digest candidate) :
    accepts digest (digest old) old .release = true ∧
    accepts digest (digest candidate) candidate .release = true ∧
    accepts digest (digest old) candidate .release = false := by
  simp [accepts, Ne.symm different]

theorem recording_cannot_validate_a_release (digest : Bytes → Bytes) (old new_ : Bytes)
    (different : digest old ≠ digest new_) :
    accepts digest (digest old) old .record = accepts digest (digest old) new_ .record ∧
    accepts digest (digest old) old .release ≠ accepts digest (digest old) new_ .release := by
  simp [accepts, Ne.symm different]

theorem same_release (digest : Bytes → Bytes) (expected old current : Bytes)
    (same : old = current) (phase : Phase) :
    accepts digest expected old phase = accepts digest expected current phase := by
  cases same
  rfl

-- The build copies both TypeScript preloads verbatim after a fixed banner.
theorem identical_copy_requires_identical_source (banner old current : Bytes) :
    banner ++ old = banner ++ current ↔ old = current := by simp

-- The state includes saved records. External events can include subprocess results
-- and scheduling decisions. Both runs receive the same events in the same order.
def trace {Program State Event Output : Type}
    (step : Program → State → Event → State × Output) (program : Program) :
    State → List Event → State × List Output
  | state, [] => (state, [])
  | state, event :: rest =>
      let (next, out) := step program state event
      let (last, later) := trace step program next rest
      (last, out :: later)

theorem identical_artifacts_preserve_trace_properties {Program State Event Output : Type}
    (step : Program → State → Event → State × Output) (old current : Program)
    (same : old = current) (initial : State) (events : List Event)
    (property : State × List Output → Prop) :
    property (trace step old initial events) ↔ property (trace step current initial events) := by
  cases same
  rfl

end Distribution

namespace BuildSync

-- One syncFile call may update the filesystem before returning a flag or raising an error.
-- Files and effects keep their original order, including when a later call fails.
inductive Result (State File Error : Type) where
  | failed (state : State) (error : Error)
  | done_ (state : State) (reported : List File)

def prepend (paths : List F) : Result S F E → Result S F E
  | .failed s error => .failed s error
  | .done_ s rest => .done_ s (paths ++ rest)

def push (step : S → F → S × Except E Bool) (s : S) (acc : List F) : List F → Result S F E
  | [] => .done_ s acc
  | file :: rest => match step s file with
    | (next, .error e) => .failed next e
    | (next, .ok changed) => push step next (if changed then acc ++ [file] else acc) rest

def collect (step : S → F → S × Except E Bool) (s : S) : List F → Result S F E
  | [] => .done_ s []
  | file :: rest => match step s file with
    | (next, .error e) => .failed next e
    | (next, .ok changed) => prepend (if changed then [file] else []) (collect step next rest)

theorem push_eq_collect (step : S → F → S × Except E Bool) (s : S) (acc files : List F) :
    push step s acc files = prepend acc (collect step s files) := by
  induction files generalizing s acc with
  | nil => simp [push, collect, prepend]
  | cons file rest ih =>
    cases h : step s file with
    | mk next outcome =>
      cases outcome with
      | error e => simp [push, collect, h, prepend]
      | ok changed =>
        cases changed <;> simp only [push, collect, h, ih]
        all_goals cases collect step next rest <;> simp [prepend, List.append_assoc]

end BuildSync

namespace InstalledPlan

inductive File where | runtime | recorder | preload | guide
  deriving DecidableEq, Repr

def original (bun mutation : Bool) : List File :=
  [.runtime] ++ (if bun then [.recorder] else []) ++
    (if mutation && bun then [.preload] else []) ++ (if mutation then [.guide] else [])

def plan (bun mutation : Bool) : List File :=
  .runtime :: ([(File.recorder, bun), (.preload, bun && mutation), (.guide, mutation)].filterMap
    fun (file, enabled) => if enabled then some file else none)

theorem order (bun mutation : Bool) : original bun mutation = plan bun mutation := by
  cases bun <;> cases mutation <;> rfl

-- A reader can change its result after each call. Retain the state at the
-- first failure and every successful read in its original order.
def run (read : S → File → S × Except E Bytes) (state : S)
    (prepared : List (File × Bytes)) : List File → S × Except E (List (File × Bytes))
  | [] => (state, .ok prepared)
  | f :: fs => match read state f with
    | (next, .error error) => (next, .error error)
    | (next, .ok body) => run read next (prepared ++ [(f, body)]) fs

theorem read_trace (read : S → File → S × Except E Bytes) (s : S) (bun mutation : Bool) :
    run read s [] (original bun mutation) = run read s [] (plan bun mutation) := by
  rw [order]

end InstalledPlan

namespace HistoricalSizes

-- Each slot keeps a file at the same path; its nonempty set of alternatives
-- includes the current file. No cross-file compatibility is assumed here.
theorem lower_bound (slots : List (Nat × Nat))
    (localMin : ∀ pair ∈ slots, pair.1 ≤ pair.2) :
    (slots.map Prod.fst).sum ≤ (slots.map Prod.snd).sum := by
  induction slots with
  | nil => simp
  | cons pair rest ih =>
    have h := localMin pair (List.mem_cons_self ..)
    have tail := ih (fun other member => localMin other (List.mem_cons_of_mem _ member))
    simpa using Nat.add_le_add h tail

end HistoricalSizes
