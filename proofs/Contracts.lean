-- These predicates model normal returns. Filesystem, Git and IPC errors are observations,
-- not assumptions that an operation will always succeed.
namespace FeedbackContracts

variable {File : Type} [DecidableEq File]

-- classification.ts first validates every assurance path against the collected paths.
def quality (all assurance : List File) : List File :=
  all.filter fun f => !(assurance.contains f)

theorem quality_iff {all assurance : List File} {f : File} :
    f ∈ quality all assurance ↔ f ∈ all ∧ f ∉ assurance := by simp [quality]

theorem classification_partition {all assurance : List File}
    (listed : ∀ f ∈ assurance, f ∈ all) (f : File) :
    (f ∈ all ↔ f ∈ quality all assurance ∨ f ∈ assurance) ∧
    ¬ (f ∈ quality all assurance ∧ f ∈ assurance) := by
  rw [quality_iff]
  constructor <;> grind

-- chooseEntries keeps the first usable entry across worktrees.
theorem chose_usable {Entry : Type} (usable : Entry → Bool) (entries : List Entry) (e : Entry)
    (picked : entries.find? usable = some e) : e ∈ entries ∧ usable e = true := by
  induction entries with
  | nil => simp at picked
  | cons first rest ih =>
    cases test : usable first with
    | true =>
      simp [List.find?, test] at picked
      subst e
      simp [test]
    | false =>
      simp [List.find?, test] at picked
      obtain ⟨member, valid⟩ := ih picked
      exact ⟨List.mem_cons_of_mem _ member, valid⟩

-- A newer usable source cannot displace an earlier usable source.
theorem first_usable {Entry : Type} (usable : Entry → Bool) (before after : List Entry) (e : Entry)
    (rejected : ∀ x ∈ before, usable x = false) (valid : usable e = true) :
    (before ++ e :: after).find? usable = some e := by
  induction before with
  | nil => simp [valid]
  | cons x xs ih =>
    have hx := rejected x (by simp)
    simp [hx, ih (fun y hy => rejected y (by simp [hy]))]

-- openVerified saves a readable pre-run digest only after an all run succeeds.
-- The postcondition compares digests, assuming no hash collision.
def reusable {Hash : Type} [DecidableEq Hash] (sameBase sameBasis : Bool)
    (saved current : Option Hash) : Bool :=
  sameBase && sameBasis && current.isSome && current == saved

theorem reusable_iff {Hash : Type} [DecidableEq Hash] (base basis : Bool)
    (saved current : Option Hash) :
    reusable base basis saved current = true ↔
      base = true ∧ basis = true ∧ ∃ h, current = some h ∧ saved = some h := by
  cases current <;> cases saved <;> simp [reusable, and_assoc] <;> grind

end FeedbackContracts

namespace SetupUpdate

-- File observations made before writeFiles. A conflict in any candidate blocks
-- the batch, including candidates that would individually be writable.
inductive Target where
  | missing | identical | differentClean | differentDirty
  deriving DecidableEq

def conflict (update : Bool) : Target → Bool
  | .differentDirty => true
  | .differentClean => !update
  | _ => false

def needsWrite : Target → Bool
  | .identical => false
  | _ => true

def batch (update newer : Bool) (targets : List Target) : Option (List Target) :=
  if newer || targets.any (conflict update) then none
  else some (targets.filter needsWrite)

theorem preflight_iff (update newer : Bool) (ts : List Target) :
    batch update newer ts = none ↔
      newer = true ∨ ∃ t ∈ ts, conflict update t = true := by
  cases newer <;> simp [batch]

theorem keep_identical (update newer : Bool) (ts writes : List Target)
    (h : batch update newer ts = some writes) : Target.identical ∉ writes := by
  unfold batch at h
  split at h
  · contradiction
  · cases h
    simp [needsWrite]

end SetupUpdate

namespace Supervisor

inductive Role where | caller | monitor

structure Policy where
  watchesParent : Bool
  readsExitReport : Bool
  killAfterMs : Option Nat
  sendsExitReport : Bool
  deriving DecidableEq

-- Original values at commandRunner and runMonitor, respectively.
def previous : Role → Policy
  | .caller => ⟨false, true, none, false⟩
  | .monitor => ⟨true, false, some 1000, true⟩

-- Only the caller sends a request in the spawn descriptor.
def fromRequest (hasRequest : Bool) : Policy :=
  ⟨!hasRequest, hasRequest, if hasRequest then none else some 1000, !hasRequest⟩

theorem policies_eq (role : Role) :
    previous role = fromRequest (match role with | .caller => true | .monitor => false) := by
  cases role <;> rfl

end Supervisor

namespace SetupUpdate

-- Two filesystem observations of the same path need not agree. When the bundle
-- originally matched and then became dirty, the second preflight blocks writes.
example : batch true false [.identical] = some [] ∧
          batch true false [.differentDirty] = none := by decide

end SetupUpdate

namespace Configuration

-- Destructuring the recognized JSON fields leaves the other own enumerable keys.
-- Under JSON.parse all supplied fields are own enumerable string keys.
theorem rejects_unknown {Key : Type} [DecidableEq Key] (known supplied : List Key) :
    supplied.filter (fun k => !(known.contains k)) = [] ↔ ∀ k ∈ supplied, k ∈ known := by
  simp

end Configuration

namespace TestDiscovery

inductive NodeKind where | directory | regular | link | other
  deriving DecidableEq

inductive Mode where | builtin | collect | mutation
  deriving DecidableEq

-- visit/recurse and emit are different actions. glob roots are selected upstream.
inductive Action where | skip | visit | emit
  deriving DecidableEq

def original (mode : Mode) (node : NodeKind) (hidden reserved testName : Bool) : Action :=
  match mode with
  | .mutation =>
    if node == .directory then (if hidden || reserved then .skip else .visit)
    else if testName then .emit else .skip
  | _ =>
    if reserved || (mode == .builtin && hidden && node == .directory) then .skip
    else if node == .directory then .visit
    else if node == .regular then .emit else .skip

def shared (mode : Mode) (node : NodeKind) (hidden reserved testName : Bool) : Action :=
  if reserved || (mode != .collect && hidden && node == .directory) then .skip
  else if node == .directory then .visit
  else if (if mode == .mutation then testName else node == .regular) then .emit else .skip

-- Neither ".git" nor "node_modules" has a Bun test suffix.
theorem step_eq (mode : Mode) (node : NodeKind) (hidden reserved testName : Bool)
    (disjoint : reserved = true → testName = false) :
    original mode node hidden reserved testName = shared mode node hidden reserved testName := by
  cases mode <;> cases node <;> cases hidden <;> cases reserved <;> cases testName <;> simp_all [original, shared]

example : shared .builtin .link false false true = .skip ∧
          shared .mutation .link false false true = .emit := by decide

-- Siblings and nested entries retain their enumeration order. A read failure
-- is observable only when the directory containing it is actually visited.
structure Entry where
  kind : NodeKind
  hidden : Bool
  reserved : Bool
  testName : Bool
  path : String
  consistent : reserved = true → testName = false

inductive Walk where
  | done
  | failed (error : String)
  | entry (node : Entry) (children siblings : Walk)

def enumerate (step : Entry → Action) : Walk → Except String (List String)
  | .done => .ok []
  | .failed e => .error e
  | .entry e children siblings => do
    let paths ← match step e with
      | .skip => pure []
      | .visit => enumerate step children
      | .emit => pure [e.path]
    return paths ++ (← enumerate step siblings)

theorem walk_eq (mode : Mode) (tree : Walk) :
    enumerate (fun e => original mode e.kind e.hidden e.reserved e.testName) tree =
    enumerate (fun e => shared mode e.kind e.hidden e.reserved e.testName) tree := by
  have actions : (fun (e : Entry) => original mode e.kind e.hidden e.reserved e.testName) =
      (fun e => shared mode e.kind e.hidden e.reserved e.testName) := by
    funext e
    exact step_eq mode e.kind e.hidden e.reserved e.testName e.consistent
  rw [actions]

end TestDiscovery

namespace ManagerSource

-- A JSON declaration is non-text, malformed text (no name before @), or a name.
inductive Declaration where
  | nonText | malformed | name (value : String)

-- Previously hintsOf rejected malformed text and deduplicated all names first.
def old (d : Declaration) (locks : List String) : Bool :=
  match d with
  | .malformed => false
  | .nonText => locks.eraseDups.isEmpty
  | .name s => (s :: locks).eraseDups.isEmpty

-- The new selector can decide whether to read any ancestor manifest before parsing hints.
def inherit (d : Declaration) (locks : List String) : Bool :=
  match d with
  | .nonText => locks.isEmpty
  | _ => false

theorem ancestor_read_eq (d : Declaration) (locks : List String) :
    old d locks = inherit d locks := by
  cases d <;> cases locks <;> simp [old, inherit, List.eraseDups_cons]
end ManagerSource

namespace VitestReach
-- query validates every returned file before classification. If no quality file
-- was reached, filtering these results for assurance preserves order and multiplicity.
theorem assurance_projection {File : Type} (fs : List File) (quality assurance : File → Bool)
    (known : ∀ f ∈ fs, quality f = true ∨ assurance f = true)
    (absent : ∀ f ∈ fs, quality f = false) :
    fs.filter assurance = fs := by
  apply List.filter_eq_self.mpr
  intro f hf
  exact (known f hf).resolve_left (by simp [absent f hf])
end VitestReach

namespace AcceptedMutations
-- The outer Option is validation success. The inner Option distinguishes
-- an unrecorded key from any recorded string, including the empty string.
abbrev Entry := String × Option String
abbrev Table := String → Option String

def build (table : Table) : List Entry → Option Table
  | [] => some table
  | (_, none) :: _ => none
  | (k, some r) :: tail => build (fun x => if x = k then some r else table x) tail

def scan (key : String) (reason : Option String) : List Entry → Option (Option String)
  | [] => some reason
  | (_, none) :: _ => none
  | (k, some r) :: tail => scan key (if key = k then some r else reason) tail

theorem lookup_after_validation (key : String) (entries : List Entry) (table : Table) :
    (build table entries).map (fun t => t key) = scan key (table key) entries := by
  induction entries generalizing table with
  | nil => rfl
  | cons entry tail ih =>
    obtain ⟨k, value⟩ := entry
    cases value with
    | none => rfl
    | some r => exact ih (fun x => if x = k then some r else table x)

-- Stopping validation as soon as the requested key is found changes the error.
example : scan "k" none [("k", some ""), ("later", none)] = none := rfl
end AcceptedMutations

namespace RecorderOwner
-- register captures the inherited owner before installing Bun's module hook.
-- With no inherited owner, only the test runner loading Bun.main assigns one.
structure Load where
  runner : Bool
  main : Bool
  path : String

def step (inherited current : Option String) (e : Load) : Option String :=
  if inherited.isNone && e.runner && e.main then some e.path else current

theorem inherited_sticks (owner : String) (events : List Load) :
    events.foldl (step (some owner)) (some owner) = some owner := by
  induction events with
  | nil => rfl
  | cons e es ih => simpa [step] using ih

theorem unowned_without_main (events : List Load)
    (noMain : ∀ e ∈ events, (e.runner && e.main) = false) :
    events.foldl (step none) none = none := by
  induction events with
  | nil => rfl
  | cons e es ih =>
    have h := noMain e (by simp)
    have unchanged : step none none e = none := by
      cases e with
      | mk runner main path => cases runner <;> cases main <;> simp_all [step]
    simpa [List.foldl, unchanged] using ih (fun a ha => noMain a (by simp [ha]))

-- One absolute path, owner and kind are fixed. register.record sets written
-- before appendFileSync. On a later read the deduplication guard skips the append.
def observe (written persisted appendSucceeds : Bool) : Bool × Bool :=
  if written then (written, persisted) else (true, persisted || appendSucceeds)

example : let first := observe false false false
          observe first.1 first.2 true = (true, false) := rfl
end RecorderOwner

namespace Relay
-- drainRelay observes a byte count. A byte in this count can already have been
-- queued at exit, or can have arrived since. Byte counts alone cannot identify
-- a continuing writer, for any positive threshold and any exact classifier.
theorem bytes_do_not_determine_origin (n : Nat) (positive : 0 < n) :
    ¬ ∃ classify : Nat → Bool, ∀ queued later : Nat,
      queued + later = n → classify n = decide (0 < later) := by
  rintro ⟨classify, h⟩
  have before := h n 0 (by simp)
  have after := h 0 n (by simp)
  simp [positive] at before after
  simp_all
end Relay

namespace CollectionAgreement

-- The collector rejects duplicates before classification. The glob result need not
-- be assumed unique: membership plus equal length accounts for every occurrence.
theorem external_iff {α : Type} [DecidableEq α] (actual expected : List α)
    (unique : actual.Nodup) :
    actual.Perm expected ↔ actual.length = expected.length ∧ actual ⊆ expected := by
  constructor
  · intro h
    exact ⟨h.length_eq, h.subset⟩
  · rintro ⟨size, subset⟩
    induction actual generalizing expected with
    | nil => simpa using size.symm
    | cons a xs ih =>
      obtain ⟨fresh, distinct⟩ := List.nodup_cons.mp unique
      have member := subset (List.mem_cons_self ..)
      apply List.cons_perm_iff_perm_erase.mpr
      refine ⟨member, ih _ distinct ?_ ?_⟩
      · simp [List.length_erase_of_mem member, ← size]
      · intro x hx
        have different : x ≠ a := fun eq => fresh (eq ▸ hx)
        exact (List.mem_erase_of_ne different).mpr (subset (List.mem_cons_of_mem a hx))

-- The two built-in lists are filtered from the same directory listing. Two names
-- that decode to the same string receive the same answer from each predicate.
private theorem filtered_sublist {α : Type} (p q : α → Bool) (xs : List α)
    (included : ∀ x ∈ xs, p x = true → q x = true) :
    (xs.filter p).Sublist (xs.filter q) := by
  induction xs with
  | nil => simp
  | cons x xs ih =>
    have tail := ih (fun y hy => included y (List.mem_cons_of_mem x hy))
    cases hp : p x with
    | true =>
      have hq := included x (by simp) hp
      simpa [hp, hq] using tail.cons_cons x
    | false =>
      cases hq : q x with
      | true => simpa [hp, hq] using tail.cons x
      | false => simpa [hp, hq] using tail

theorem built_in_iff {α : Type} (p q : α → Bool) (xs : List α) :
    xs.filter p = xs.filter q ↔
      (xs.filter p).length = (xs.filter q).length ∧ xs.filter p ⊆ xs.filter q := by
  constructor
  · intro eq; simp [eq]
  · rintro ⟨size, included⟩
    apply List.Sublist.eq_of_length _ size
    exact filtered_sublist p q xs fun x hx hp =>
      (List.mem_filter.mp (included (List.mem_filter.mpr ⟨hx, hp⟩))).2

example : ([1, 1] : List Nat).length = [1, 2].length ∧
    ([1, 1] : List Nat) ⊆ [1, 2] ∧ ¬ ([1, 1] : List Nat).Perm [1, 2] := by decide

end CollectionAgreement

namespace HookLines

structure Line where
  terminator : String
  opens : List String
  commits : Bool

-- Tokens represent the actual line scanner's lexical decisions, including
-- tab stripping. The proof does not assume it is a complete shell parser.
def kept : List Line → List String → List Bool
  | [], _ => []
  | l :: ls, [] => l.commits :: kept ls l.opens
  | l :: ls, d :: ds => kept ls (if l.terminator = d then ds else d :: ds)

def stream : List Line → List String → Bool
  | [], _ => false
  | l :: ls, [] => l.commits || stream ls l.opens
  | l :: ls, d :: ds => stream ls (if l.terminator = d then ds else d :: ds)

theorem streaming_eq (lines : List Line) (pending : List String) :
    stream lines pending = (kept lines pending).any id := by
  induction lines generalizing pending with
  | nil => rfl
  | cons line lines ih => cases pending <;> simp [stream, kept, ih]

-- Even the first delimiter and the number of pending delimiters together do
-- not determine how a suffix will be interpreted.
example : let lines : List Line := [⟨"A", [], false⟩, ⟨"B", [], false⟩, ⟨"", [], true⟩]
          stream lines ["A", "B"] ≠ stream lines ["A", "C"] := by decide

end HookLines

namespace RecordSnapshots

-- Each successful rename installs the entire snapshot of one session.
def publish {α : Type} (_disk snapshot : α) := snapshot

theorem last_snapshot {α : Type} (disk first last : α) :
    publish (publish disk first) last = last := rfl

example : let empty := (false, false)
          publish (publish empty (true, false)) (false, true) ≠ (true, true) := by decide

end RecordSnapshots

namespace SetupWrite

inductive Step (α : Type) where
  | write (file : α) | failure

-- The list records completed writes in order. An I/O error prevents all later
-- writes; writeFiles does not rewind writes that have already returned.
def completed {α : Type} : List (Step α) → List α
  | [] | .failure :: _ => []
  | .write file :: rest => file :: completed rest

theorem prefix_at_error {α : Type} (writes : List α) (rest : List (Step α)) :
    completed (writes.map Step.write ++ .failure :: rest) = writes := by
  induction writes <;> simp_all [completed]

end SetupWrite

namespace CommandTermination

inductive Outcome where
  | spawnError | supervisionError | alreadyReported | failed | missingReport | returned
  deriving DecidableEq

def finish (spawnError supervisionError cancelled disallowed reporter sentinel hasReport : Bool) : Outcome :=
  if spawnError then .spawnError
  else if supervisionError then .supervisionError
  else if cancelled || disallowed then
    if reporter && sentinel then .alreadyReported else .failed
  else if reporter && !hasReport then .missingReport else .returned

theorem returns_iff (s f c d r x h : Bool) :
    finish s f c d r x h = .returned ↔
    s = false ∧ f = false ∧ c = false ∧ d = false ∧ (r = false ∨ h = true) := by
  cases s <;> cases f <;> cases c <;> cases d <;> cases r <;> cases x <;> cases h <;> decide

theorem first_error (f c d r x h : Bool) :
    finish true f c d r x h = .spawnError := rfl

-- A successful supervisor can report child exit 5. Success of the supervisor
-- alone never supplies the missing child's actual exit status.
example : finish false false false false true false false = .missingReport := rfl

end CommandTermination

namespace HookOutputs

-- Eligibility is observed for all directories before the first command starts.
-- On that frozen sequence, the hook appends a failure or a notice, or neither.
inductive Outcome where
  | pass | failure (text : String) | notice (text : String)

def failures : Outcome → Option String
  | .failure s => some s
  | _ => none

def notices : Outcome → Option String
  | .notice s => some s
  | _ => none

def collect (acc : List String × List String) : Outcome → List String × List String
  | .pass => acc
  | .failure s => (acc.1 ++ [s], acc.2)
  | .notice s => (acc.1, acc.2 ++ [s])

theorem stable_partition (xs : List Outcome) (acc : List String × List String) :
    xs.foldl collect acc = (acc.1 ++ xs.filterMap failures, acc.2 ++ xs.filterMap notices) := by
  induction xs generalizing acc with
  | nil => simp
  | cons x xs ih => cases x <;> simp [List.foldl_cons, List.filterMap, ih, collect, failures, notices, List.append_assoc]

end HookOutputs

namespace VitestResultSet

-- The runner requires every selected file. It also admits additional quality
-- files and duplicates, after validating every reported filename.
def accepted {α : Type} (quality selected reported : List α) : Prop :=
  reported ≠ [] ∧ (∀ x ∈ reported, x ∈ quality) ∧ (∀ x ∈ selected, x ∈ reported)

theorem membership_determines_result {α : Type} (q s left right : List α)
    (same : ∀ x, x ∈ left ↔ x ∈ right) : accepted q s left ↔ accepted q s right := by
  have empty : left = [] ↔ right = [] := by
    cases left <;> cases right <;> simp_all <;> grind
  unfold accepted
  constructor <;> rintro ⟨hne, hq, hs⟩
  · exact ⟨fun e => hne (empty.mpr e), fun x hx => hq x ((same x).mpr hx), fun x hx => (same x).mp (hs x hx)⟩
  · exact ⟨fun e => hne (empty.mp e), fun x hx => hq x ((same x).mp hx), fun x hx => (same x).mpr (hs x hx)⟩

example : accepted [1, 2] [1] [1, 2, 1] := by simp [accepted]
end VitestResultSet

namespace MonitorCancellation

structure State where
  cancelled : Bool
  timerAllocated : Bool

inductive Event where
  | signal | close | other

-- Allocation remains recorded after clearTimeout. The callback clears the handle
-- only if one was allocated and does not reset the variable.
def step (monitor active : Bool) (s : State) : Event → State
  | .signal => if active then ⟨true, s.timerAllocated || (!s.cancelled && monitor)⟩ else s
  | _ => s

theorem timer_implies_cancel (monitor : Bool) (events : List (Bool × Event)) :
    let final := events.foldl (fun s e => step monitor e.1 s e.2) ⟨false, false⟩
    final.timerAllocated = true → final.cancelled = true := by
  have preserve (s : State) (h : s.timerAllocated = true → s.cancelled = true) :
      ∀ xs : List (Bool × Event), let t := xs.foldl (fun u e => step monitor e.1 u e.2) s
                                  t.timerAllocated = true → t.cancelled = true := by
    intro xs
    induction xs generalizing s with
    | nil => exact h
    | cons head tail ih =>
      apply ih
      obtain ⟨active, event⟩ := head
      cases event <;> cases active <;> simp_all [step]
  exact preserve ⟨false, false⟩ (by decide) events
end MonitorCancellation

namespace ArgumentBatches

-- Each list element is one argument's byte cost, including its terminating NUL.
-- eager accumulates completed groups. stream emits a group at the first overflow.
def eager (limit : Nat) (done_ : List (List Nat)) (group : List Nat) (size : Nat) :
    List Nat → List (List Nat)
  | [] => if group.isEmpty then done_ else done_ ++ [group]
  | x :: xs => if !group.isEmpty && size + x > limit then
      eager limit (done_ ++ [group]) [x] x xs
    else eager limit done_ (group ++ [x]) (size + x) xs

def stream (limit : Nat) (group : List Nat) (size : Nat) : List Nat → List (List Nat)
  | [] => if group.isEmpty then [] else [group]
  | x :: xs => if !group.isEmpty && size + x > limit then
      group :: stream limit [x] x xs
    else stream limit (group ++ [x]) (size + x) xs

theorem same_groups (limit size : Nat) (done_ : List (List Nat)) (group xs : List Nat) :
    eager limit done_ group size xs = done_ ++ stream limit group size xs := by
  induction xs generalizing size done_ group with
  | nil => simp [eager, stream]; split <;> simp
  | cons x xs ih =>
    simp only [eager, stream]
    split <;> simp_all [List.append_assoc]

theorem preserve_arguments (limit size : Nat) (group xs : List Nat) :
    (stream limit group size xs).flatten = group ++ xs := by
  induction xs generalizing size group with
  | nil => cases group <;> simp [stream]
  | cons x xs ih => simp only [stream]; split <;> simp [ih, List.append_assoc]

-- The bound is conditional: a single argument may itself exceed the limit.
example : stream 3 [] 0 [4, 1] = [[4], [1]] := by decide
end ArgumentBatches

namespace MutationReport

inductive Outcome where
  | killed | survived | uncovered | timedOut | ignored | uncompilable | unknown
  deriving DecidableEq

-- The old list renderer first discards non-reportable rows, then keys rejected
-- by typechecking. The grouped renderer checks the key and projects a bucket.
inductive Bucket where | survived | uncovered | timedOut | errors
  deriving DecidableEq

def original (s : Outcome) (rejected : Bool) : Option Bucket :=
  if s == .ignored || s == .uncompilable || rejected then none else
  match s with
  | .unknown => some .errors
  | .timedOut => some .timedOut
  | .survived => some .survived
  | .uncovered => some .uncovered
  | _ => none

def grouped (s : Outcome) (rejected : Bool) : Option Bucket :=
  if rejected then none else
  match s with
  | .survived => some .survived
  | .uncovered => some .uncovered
  | .timedOut => some .timedOut
  | .unknown => some .errors
  | _ => none

structure Row where
  key : Nat
  outcome : Outcome
  payload : Nat

def project (put : Outcome → Bool → Option Bucket) (bad : Nat → Bool) (r : Row) :=
  (put r.outcome (bad r.key)).map (fun b => (b, r.payload))

theorem same_list (rows : List Row) (bad : Nat → Bool) :
    rows.filterMap (project original bad) = rows.filterMap (project grouped bad) := by
  have eq : original = grouped := by
    funext s rejected
    cases s <;> cases rejected <;> rfl
  rw [eq]

-- Checking eligibility before selecting the first matching row changes keyed results.
def eligible (r : Row) := r.outcome == .survived || r.outcome == .uncovered

example :
    let rows : List Row := [⟨1, .killed, 0⟩, ⟨1, .survived, 1⟩]
    ((rows.find? (fun r => r.key == 1)).filter eligible).isSome = false ∧
    ((rows.filter eligible).find? (fun r => r.key == 1)).isSome = true := by decide

-- Unknown status text and type-check diagnostics are kept as payloads, including "".
inductive KeyResult where
  | rejected | verdict (s : Outcome) | error (message : String)
  deriving DecidableEq

def originalKey (s : Outcome) (unknownReason : String) (checked : Option String) : KeyResult :=
  match s with
  | .ignored => .rejected
  | .uncompilable => .error "型検査に通りません"
  | .unknown => .error unknownReason
  | .survived | .uncovered => checked.elim (.verdict s) KeyResult.error
  | _ => .verdict s

def groupedKey (s : Outcome) (unknownReason : String) (checked : Option String) : KeyResult :=
  let reason := if s == .survived || s == .uncovered then checked else none
  if s == .ignored then .rejected
  else if s == .unknown then .error unknownReason
  else if s == .uncompilable || reason.isSome then .error (reason.getD "型検査に通りません")
  else .verdict s

theorem same_key (s : Outcome) (unknownReason : String) (checked : Option String) :
    originalKey s unknownReason checked = groupedKey s unknownReason checked := by
  cases s <;> cases checked <;> rfl

end MutationReport

namespace LockfileSearch

-- Each row contains the filesystem and Git observations for one directory in
-- nearest-first order. The root is always examined using its local observations.
def scan (keep : α → Bool) : List (List α) → List α
  | [] => []
  | row :: rest =>
    match row.filter keep with
    | [] => scan keep rest
    | x :: xs => x :: xs

theorem same_first (keep : α → Bool) (rows : List (List α)) :
    scan keep rows =
      (((rows.map (fun row => row.filter keep)).find? (fun row => !row.isEmpty)).getD []) := by
  induction rows with
  | nil => rfl
  | cons head tail ih =>
    cases h : head.filter keep with
    | nil => simpa [scan, h, List.find?] using ih
    | cons x xs => simp [scan, h]

def nearest (localHits : List α) (keep : α → Bool) (ancestors : List (List α)) :=
  if localHits.isEmpty then scan keep ancestors else localHits

theorem local_shadows_all (x : α) (xs : List α) (keep : α → Bool) (rows : List (List α)) :
    nearest (x :: xs) keep rows = x :: xs := rfl

-- Picking the first directory with any hint and then filtering loses a farther match.
example : scan (· == 2) [[1], [2]] = [2] ∧
    (scan (fun _ => true) [[1], [2]]).filter (· == 2) = ([] : List Nat) := by decide

end LockfileSearch

namespace GlobSelection

-- The concrete glob compiler supplies the predicate. A rule may list several
-- tests, including repeats, and multiple rules may match the same path.
structure Rule (α β : Type) where
  inputs : List α
  targets : List β

def mapped (accepts : α → Bool) (rules : List (Rule α β)) :=
  (rules.filter (fun r => r.inputs.any accepts)).flatMap Rule.targets

theorem mapped_append (accepts : α → Bool) (left right : List (Rule α β)) :
    mapped accepts (left ++ right) = mapped accepts left ++ mapped accepts right := by
  simp [mapped, List.filter_append, List.flatMap_append]

theorem full_run_iff (changed : Bool) (accepts : α → Bool) (builtin supplied : List α) :
    (changed || (builtin ++ supplied).any accepts) = true ↔
      changed = true ∨ (∃ g ∈ builtin, accepts g = true) ∨ (∃ g ∈ supplied, accepts g = true) := by
  simp [List.any_append, List.any_eq_true]

example : mapped (· == 1) [⟨[1, 1], [3, 3]⟩, ⟨[1], [2]⟩] = ([3, 3, 2] : List Nat) := by decide

end GlobSelection

namespace PlacementScan

-- Rows are the successive successful reads of one scan. A directory or file can
-- supply different rows to the version scan and to the subsequent conflict scan.
structure Row where
  path : String
  previous : Option String
  body : String

def changed (r : Row) := r.previous != some r.body

theorem filtered_scan (rows : List Row) (decideRow : Row → Option α)
    (skip : ∀ r, changed r = false → decideRow r = none) :
    (rows.filter changed).filterMap decideRow = rows.filterMap decideRow := by
  induction rows with
  | nil => rfl
  | cons r rs ih =>
    cases h : changed r <;> cases d : decideRow r <;> simp_all [List.filterMap]

def newer (version : String → Option α) (atLeast : α → α → Bool) (r : Row) : Option String := do
  let old ← r.previous >>= version
  let next ← version r.body
  if atLeast next old then none else some r.path

theorem version_scan (rows : List Row) (version : String → Option α) (atLeast : α → α → Bool)
    (refl : ∀ v, atLeast v v = true) :
    (rows.filter changed).filterMap (newer version atLeast) =
      rows.filterMap (newer version atLeast) := by
  apply filtered_scan
  intro r skip
  have eq : r.previous = some r.body := by simpa [changed] using skip
  unfold newer
  rw [eq]
  cases h : version r.body <;> simp [h, refl]

def pending (dirty : String → Bool) (update : Bool) (r : Row) : Option (String × Bool) :=
  if r.previous == some r.body then none
  else some (r.path, r.previous.isSome && (!update || dirty r.path))

theorem conflict_scan (rows : List Row) (dirty : String → Bool) (update : Bool) :
    (rows.filter changed).filterMap (pending dirty update) = rows.filterMap (pending dirty update) := by
  apply filtered_scan
  intro r skip
  have eq : r.previous = some r.body := by simpa [changed] using skip
  simp [pending, eq]

-- Reusing an earlier read can turn an update of a current file into a conflict.
example :
    pending (fun _ => true) true ⟨"runtime", some "old", "current"⟩ = some ("runtime", true) ∧
    pending (fun _ => true) true ⟨"runtime", some "current", "current"⟩ = none := by decide

end PlacementScan

namespace SelectionExecution

inductive Choice where | none | exempt | someFiles | all
  deriving DecidableEq
inductive Outcome where | none | exempt | ran (full : Bool)
  deriving DecidableEq

-- run models the callback completing, including all result checks and cleanup.
-- Notices are emitted before this phase. Both runners return the same full bit.
def finish (run : Choice → Except ε Unit) : Choice → Except ε Outcome
  | .none => .ok .none
  | .exempt => .ok .exempt
  | .someFiles => (run .someFiles).map (fun _ => .ran false)
  | .all => (run .all).map (fun _ => .ran true)

def verifiedSave : Except ε Outcome → Bool
  | .ok (.ran true) => true
  | _ => false

theorem save_iff (run : Choice → Except ε Unit) (choice : Choice) :
    verifiedSave (finish run choice) = true ↔ choice = .all ∧ run .all = .ok () := by
  cases choice <;> simp [finish, verifiedSave]
  · cases run .someFiles <;> rfl
  · cases run .all <;> simp [Except.map]

end SelectionExecution

namespace ExternalCommand

-- "changed -- command" can run a program that emits a marker after an arbitrary
-- computation. Suppose a computable checker classified "never emits the marker"
-- for every command/input pair, always giving either a proof or a counterexample.
-- In a language able to invoke the checker, the diagonal program takes p as
-- input and emits precisely when checker p p predicts that it never will.
theorem no_exhaustive_marker_checker {Program : Type}
    (neverEmits : Program → Program → Bool) (emits : Program → Program → Prop)
    (correct : ∀ p x, neverEmits p x = true ↔ ¬ emits p x)
    (diagonal : ∃ d, ∀ p, emits d p ↔ neverEmits p p = true) : False := by
  obtain ⟨d, behavior⟩ := diagonal
  have impossible : emits d d ↔ ¬ emits d d := (behavior d).trans (correct d d)
  have no : ¬ emits d d := fun yes => (impossible.mp yes) yes
  exact no (impossible.mpr no)

end ExternalCommand

namespace RuntimeDispatch

inductive Operation where | affected | classification | changed | mutation

-- The match predicate is the result of checking the corresponding script body.
-- Names are arbitrary strings, including the empty string.
def connected (name event legacy : String) (others : List String)
    (present : Bool) (calls : String → Bool) : String :=
  if present then name else ((event :: legacy :: others).find? calls).getD name

def script (op : Operation) (name event legacy : String) (others : List String)
    (present : Bool) (calls : String → Bool) : Option String :=
  match op with
  | .affected | .classification => some (connected name event legacy others present calls)
  | .changed => if calls event then some event else none
  | .mutation => none

theorem priority (name event legacy : String) (others : List String) (calls : String → Bool) :
    connected name event legacy others false calls =
      (if calls event then event else if calls legacy then legacy
       else (others.find? calls).getD name) := by
  cases he : calls event <;> cases hl : calls legacy <;>
    simp [connected, List.find?, he, hl]

theorem changed_uses_only_event (name event legacy : String) (others : List String)
    (present : Bool) (calls : String → Bool) (result : String) :
    script .changed name event legacy others present calls = some result ↔
      calls event = true ∧ event = result := by
  cases h : calls event <;> simp [script, h]

-- The renderer may implement any manager's separator or argument quoting.
-- Keep the raw invocation opaque: this equivalence does not assume it succeeds.
def originalRetry (op : Operation) (connectedName event raw : String)
    (matchesEvent : Bool) (emit : String → List String → String) (args : List String) : String :=
  match op with
  | .affected | .classification => emit connectedName args
  | .changed => if matchesEvent then emit event [] else raw
  | .mutation => raw

def formatRetry (op : Operation) (chosen : Option String) (raw : String)
    (emit : String → List String → String) (args : List String) : String :=
  match chosen with
  | none => raw
  | some name => emit name (match op with | .changed => [] | _ => args)

theorem same_retry (op : Operation) (name event legacy raw : String) (others args : List String)
    (present : Bool) (calls : String → Bool) (emit : String → List String → String) :
    formatRetry op (script op name event legacy others present calls) raw emit args =
      originalRetry op (connected name event legacy others present calls) event raw
        (calls event) emit args := by
  cases op <;> cases h : calls event <;> simp [formatRetry, originalRetry, script, h]

-- AllSettled returns results in input order regardless of completion order.
def joined {α β ε : Type} (collection : Except ε α) (comparison : Except ε β) : Except ε (α × β) := do
  let a ← collection
  let b ← comparison
  .ok (a, b)

theorem first_failure (e : ε) (other : Except ε β) :
    joined (.error e : Except ε α) other = .error e := rfl

theorem success_iff (a : α) (b : β) (c : Except ε α) (d : Except ε β) :
    joined c d = .ok (a,b) ↔ c = .ok a ∧ d = .ok b := by
  cases c <;> cases d <;> simp [joined, Bind.bind, Except.bind]

end RuntimeDispatch

namespace DirectoryScan

-- A finite, ordered forest after the caller's exclusion test. Symlinks are
-- leaves. Keeping pruned nodes explicit lets the proof cover arbitrary subtrees.
inductive Forest where
  | endOfDir
  | leaf (path : String) (rest : Forest)
  | dir (path : String) (children rest : Forest)
  | skip (children rest : Forest)
inductive Mode where | leaves | list | tree
  deriving DecidableEq

-- Observable sequence for each original consumer.
def leaves : Forest → List String
  | .endOfDir => []
  | .leaf p r => p :: leaves r
  | .dir _ c r => leaves c ++ leaves r
  | .skip _ r => leaves r

def listing : Forest → List String
  | .endOfDir => []
  | .leaf p r | .dir p _ r => p :: listing r
  | .skip _ r => listing r

def tree : Forest → List String
  | .endOfDir => []
  | .leaf p r => p :: tree r
  | .dir p c r => p :: (tree c ++ tree r)
  | .skip _ r => tree r

-- The shared visitor appends into one buffer and recurses before the next sibling.
def visit (mode : Mode) : Forest → List String → List String
  | .endOfDir, acc => acc
  | .leaf p r, acc => visit mode r (acc ++ [p])
  | .dir p c r, acc =>
    let emitted := if mode = .leaves then acc else acc ++ [p]
    visit mode r (if mode = .list then emitted else visit mode c emitted)
  | .skip _ r, acc => visit mode r acc

theorem visit_preserves_order (mode : Mode) (f : Forest) (acc : List String) :
    visit mode f acc = acc ++ (match mode with
      | .leaves => leaves f | .list => listing f | .tree => tree f) := by
  induction f generalizing acc <;> cases mode <;>
    simp_all [visit, leaves, listing, tree, List.append_assoc]

end DirectoryScan

namespace InstallPlan

inductive Decision where | add | keep | conflict deriving DecidableEq

def decideVersion (want : String) (dev regular : Option String) : Decision :=
  match dev <|> regular with
  | none => .add
  | some v => if v = want then .keep else .conflict

theorem missing_iff (want : String) (dev regular : Option String) :
    decideVersion want dev regular = .add ↔ dev = none ∧ regular = none := by
  cases dev <;> cases regular <;> simp [decideVersion, Option.orElse] <;> split <;> simp_all

-- A successful install can leave a conflicting declaration in dependencies.
example : decideVersion "1.0.0" (some "1.0.0") (some "2.0.0") = .keep := by decide

end InstallPlan

namespace JsonObjectBoundary

-- File absence, parse errors, and valid non-object JSON are distinct at the
-- required reader. Optional consumers observe only the projected object.
inductive Input (ε Object : Type) where
  | failed (error : ε)
  | other
  | object (value : Object)

def required (shapeError : ε) : Input ε Object → Except ε Object
  | .failed error => .error error
  | .other => .error shapeError
  | .object value => .ok value

def inspectOptional (project : Object → α) : Input ε Object → Option α
  | .object value => some (project value)
  | _ => none

theorem optional_projection (shapeError : ε) (project : Object → α) (input : Input ε Object) :
    ((required shapeError input).toOption.map project) = inspectOptional project input := by
  cases input <;> rfl

end JsonObjectBoundary

namespace HookOutput

-- Joining a pre-rendered failure block is equivalent to appending one notice
-- block to the nonempty list of failures. Empty messages still count as rows.
theorem denial_text (failures notices : List String) (hf : failures ≠ []) :
    "\n\n".intercalate (["\n\n".intercalate failures] ++
      (if notices.isEmpty then [] else ["\n".intercalate notices])) =
    "\n\n".intercalate (failures ++
      (if notices.isEmpty then [] else ["\n".intercalate notices])) := by
  cases notices with
  | nil => simp
  | cons n ns => simp [String.intercalate_append_of_ne_nil hf (by simp :
        ["\n".intercalate (n :: ns)] ≠ [])]

end HookOutput

namespace ComparisonStartup

-- Inputs here have passed argument validation. Only an explicit option appears
-- in affected's retry argv. An environment ref is replayed in an assignment.
inductive Origin where | option | environment deriving DecidableEq
inductive Mode where | affected | changed deriving DecidableEq

def specified (option env : Option String) : Option (Origin × String) :=
  (option.map fun ref => (Origin.option, ref)).orElse
    (fun _ => env.map fun ref => (Origin.environment, ref))

def oldArgs (mode : Mode) (source : Option (Origin × String)) :=
  match mode, source with
  | .affected, some (.option, ref) => ["--base", ref]
  | _, _ => []

def groupedArgs (mode : Mode) (option : Option String) :=
  match mode, option with
  | .affected, some ref => ["--base", ref]
  | _, _ => []

theorem retry_args_eq (mode : Mode) (option env : Option String) :
    oldArgs mode (specified option env) = groupedArgs mode option := by
  cases mode <;> cases option <;> cases env <;> rfl

end ComparisonStartup

namespace ProjectTraversal

-- Materialize the insertion order of the JS Set after visiting a prefix.
-- The baseline queue can still contain duplicates of visited or pending paths.
variable {Path : Type} [DecidableEq Path]

def insertNew (order : List Path) (path : Path) :=
  if path ∈ order then order else order ++ [path]

def materialize (visited pending : List Path) := pending.foldl insertNew visited

theorem visited_prefix (visited pending : List Path) :
    ∃ suffix, materialize visited pending = visited ++ suffix := by
  induction pending generalizing visited with
  | nil => exact ⟨[], by simp [materialize]⟩
  | cons x xs ih =>
    obtain ⟨tail, h⟩ := ih (insertNew visited x)
    change materialize (insertNew visited x) xs = _ at h
    by_cases hx : x ∈ visited
    · exact ⟨tail, by simpa [materialize, insertNew, hx] using h⟩
    · exact ⟨x :: tail, by simpa [materialize, insertNew, hx, List.append_assoc] using h⟩

-- A skipped queue item emits no query and does not change the projected order.
theorem skip_seen (visited pending : List Path) (x : Path) (seen : x ∈ visited) :
    materialize visited (x :: pending) = materialize visited pending := by
  simp [materialize, insertNew, seen]

-- The next emitted query really is the next item of the ordered Set.
theorem next_project (visited pending : List Path) (x : Path) (fresh : x ∉ visited) :
    ∃ tail, materialize visited (x :: pending) = visited ++ x :: tail := by
  obtain ⟨tail, h⟩ := visited_prefix (visited ++ [x]) pending
  exact ⟨tail, by simpa [materialize, insertNew, fresh, List.append_assoc] using h⟩

-- Appending even repeated or cyclic references to the old queue has exactly
-- the effect of adding those references to the existing Set in order.
theorem discover (visited pending refs : List Path) (x : Path) (fresh : x ∉ visited) :
    materialize (visited ++ [x]) (pending ++ refs) =
      refs.foldl insertNew (materialize visited (x :: pending)) := by
  simp [materialize, List.foldl_append, insertNew, fresh]

end ProjectTraversal

namespace ProjectTraversal

variable {Path : Type} [DecidableEq Path]

-- A query consumes one of the as-yet unqueried reachable paths. A duplicate
-- never adds references and simply shortens the pending queue. Taking the
-- finite reachable universe as input gives a termination measure even on cycles.
def queries (refs : Path → List Path) (remaining : List Path) : List Path → List Path
  | [] => []
  | x :: tail =>
    if _h : x ∈ remaining then
      x :: queries refs (remaining.erase x) (tail ++ refs x)
    else queries refs remaining tail
termination_by pending => (remaining.length, pending.length)
decreasing_by
  · apply Prod.Lex.left
    simp [List.length_erase_of_mem _h, Nat.sub_lt, List.length_pos_of_mem _h]
  · exact Prod.Lex.right _ (by simp)

theorem query_mem (refs : Path → List Path) (remaining pending : List Path) :
    ∀ x ∈ queries refs remaining pending, x ∈ remaining := by
  fun_induction queries refs remaining pending with
  | case1 => simp
  | case2 remaining x tail hx ih =>
    intro y hy
    rcases List.mem_cons.mp hy with rfl | h
    · exact hx
    · exact List.mem_of_mem_erase (ih y h)
  | case3 remaining x tail hx ih => exact ih

theorem once_per_project (refs : Path → List Path) (remaining pending : List Path)
    (unique : remaining.Nodup) : (queries refs remaining pending).Nodup := by
  fun_induction queries refs remaining pending with
  | case1 => simp
  | case2 remaining x tail hx ih =>
    apply List.nodup_cons.mpr
    exact ⟨fun h => unique.not_mem_erase (query_mem _ _ _ x h), ih (unique.erase _)⟩
  | case3 remaining x tail hx ih => exact ih unique

-- Every pending path still eligible for a query is eventually emitted.
theorem queued_project (refs : Path → List Path) (remaining pending : List Path) (y : Path)
    (eligible : y ∈ remaining) (queued : y ∈ pending) : y ∈ queries refs remaining pending := by
  fun_induction queries refs remaining pending with
  | case1 => simp_all
  | case2 remaining x tail hx ih =>
    by_cases eq : y = x
    · simp [eq]
    · have later : y ∈ tail := (List.mem_cons.mp queued).resolve_left eq
      exact List.mem_cons_of_mem _ (ih (by simpa [List.mem_erase_of_ne eq] using eligible)
        (List.mem_append_left _ later))
  | case3 remaining x tail hx ih =>
    have ne : y ≠ x := fun eq => hx (eq ▸ eligible)
    exact ih eligible ((List.mem_cons.mp queued).resolve_left ne)

theorem follows_reference (refs : Path → List Path) (remaining pending : List Path) :
    ∀ x ∈ queries refs remaining pending, ∀ y ∈ refs x, y ∈ remaining →
      y ∈ queries refs remaining pending := by
  fun_induction queries refs remaining pending with
  | case1 => simp
  | case2 remaining first tail hf ih =>
    intro x hx y hy eligible
    by_cases eq : y = first
    · simp [eq]
    · have later : y ∈ remaining.erase first := by
        simpa [List.mem_erase_of_ne eq] using eligible
      apply List.mem_cons_of_mem
      rcases List.mem_cons.mp hx with rfl | inTail
      · exact queued_project _ _ _ _ later (List.mem_append_right _ hy)
      · exact ih x inTail y hy later
  | case3 remaining first tail hf ih => exact ih

end ProjectTraversal

namespace ProjectTraversal

-- A checker can return one fresh path each time: config n references config
-- n+1. The pending queue never empties, although it never contains a duplicate.
def freshChain : Nat → List Nat → List Nat
  | 0, queue => queue
  | _ + 1, [] => []
  | steps + 1, x :: rest => freshChain steps (rest ++ [x + 1])

theorem infinite_references (steps first : Nat) :
    freshChain steps [first] = [first + steps] := by
  induction steps generalizing first with
  | zero => rfl
  | succ n ih => simpa [freshChain, Nat.add_assoc, Nat.add_comm, Nat.add_left_comm] using ih (first + 1)

end ProjectTraversal

namespace TargetLint

inductive Decision where | outside | inspectRules | inside | failed deriving DecidableEq

-- Input is the process result and the ignore marker in the tool's specified
-- stream. Missing or signal exit status fails the same status test.
def decision (marker eslint : Bool) (code : Option Int) : Decision :=
  if marker then .outside
  else if code == some 0 || code == some 1 then
    if eslint then .inspectRules else .inside
  else .failed

theorem failed_iff (marker eslint : Bool) (code : Option Int) :
    decision marker eslint code = .failed ↔ marker = false ∧ code ≠ some 0 ∧ code ≠ some 1 := by
  cases marker <;> cases eslint <;> simp [decision] <;> grind

example : decision true false (some 2) = .outside := rfl

end TargetLint

namespace GitInventory

inductive Mode where | all | existing | status deriving DecidableEq
inductive Scope where | directory | tree | selected (paths : List String) deriving DecidableEq

-- Nothing skips the subprocess. An invocation with no pathspec lists the whole local directory.
def scopeArgs : Scope → Option (List String)
  | .directory => some ["-z"]
  | .tree => some ["--full-name", "-z", "--", ":/"]
  | .selected [] => none
  | .selected paths => some (["-z", "--"] ++ paths)

def legacy (whole : Bool) (paths : List String) :=
  (if whole then ["--full-name"] else []) ++ ["-z"] ++
    (if whole then ["--", ":/"] else if paths.isEmpty then [] else "--" :: paths)

theorem scope_arguments (s : Scope) :
    scopeArgs s = match s with
      | .directory => some (legacy false [])
      | .tree => some (legacy true [])
      | .selected paths => if paths.isEmpty then none else some (legacy false paths) := by
  cases s with
  | directory | tree => rfl
  | selected paths => cases paths <;> rfl

def switches (m : Mode) : Bool × Bool := (decide (m = .status), decide (m = .existing))

-- Exactly the three old call patterns are reachable. A status scan never omits deletions.
theorem representable (status existing : Bool) :
    (∃ m, switches m = (status, existing)) ↔ ¬ (status = true ∧ existing = true) := by
  constructor
  · rintro ⟨m, hm⟩ ⟨rfl, rfl⟩
    cases m <;> simp [switches] at hm
  · intro h
    cases status <;> cases existing
    · exact ⟨.all, rfl⟩
    · exact ⟨.existing, rfl⟩
    · exact ⟨.status, rfl⟩
    · exact False.elim (h ⟨rfl, rfl⟩)

-- The executable fixture holds base and porcelain bytes fixed across a commit.
-- A decoder of just those two inputs therefore cannot produce both required lists.
theorem porcelain_loses_history (decode : Base → Bytes → List Path)
    (base : Base) (status : Bytes) (before after : List Path) (different : before ≠ after) :
    ¬ (decode base status = before ∧ decode base status = after) := by
  rintro ⟨h₁, h₂⟩
  exact different (h₁.symm.trans h₂)

end GitInventory

namespace TargetFileCoverage

variable {Path : Type}

-- The predicate represents membership of a JS Set. Each insertion is
-- independent of earlier projects, even when two spellings canonicalize alike.
def insertPath (seen : Path → Prop) (path : Path) := fun key => seen key ∨ key = path

theorem after_files (paths : List Path) (seen : Path → Prop) (key : Path) :
    paths.foldl insertPath seen key ↔ seen key ∨ key ∈ paths := by
  induction paths generalizing seen with
  | nil => simp
  | cons p ps ih => simp [ih, insertPath, or_assoc]

theorem after_projects (projects : List (List Path)) (seen : Path → Prop) (key : Path) :
    projects.foldl (fun acc paths => paths.foldl insertPath acc) seen key ↔
      seen key ∨ key ∈ projects.flatten := by
  induction projects generalizing seen with
  | nil => simp
  | cons ps rest ih => simp [ih, after_files, or_assoc]

theorem outside_order (projects : List (List Path)) (tests : List Path) :
    (by classical exact tests.filter (fun test => decide
      (¬projects.foldl (fun acc paths => paths.foldl insertPath acc) (fun _ => False) test))) =
    (by classical exact tests.filter (fun test => decide (test ∉ projects.flatten))) := by
  classical
  simp [after_projects]

end TargetFileCoverage

namespace ExternalCommand

-- "safe" means no execution prefix contains a particular line on stdout.
-- If a claimed total checker can itself run as a program, a child can ask it
-- about (input,input), then print that line exactly when it predicts safety.
theorem no_total_marker_checker {Program : Type} (emits : Program → Program → Prop)
    (saysSafe : Program → Program → Bool) (child : Program)
    (childBehavior : ∀ input, emits child input ↔ saysSafe input input = true) :
    ¬ ∀ program input, saysSafe program input = true ↔ ¬ emits program input := by
  intro correct
  have self := (childBehavior child).trans (correct child child)
  by_cases prints : emits child child
  · exact self.mp prints prints
  · exact prints (self.mpr prints)

end ExternalCommand

namespace BunfigMutation

-- The unchanged lexer emits a nonempty header name, or classifies a field by
-- its install. prefix. Blank lines and comments contribute no event.
inductive Line where
  | header (name : String)
  | field (dottedInstall : Bool)

def install (name : String) := name == "install" || name.startsWith "install."

def original (table : Option String) : List Line → Bool
  | [] => true
  | .header name :: rest => original (some name) rest
  | .field dotted :: rest => table.elim dotted install && original table rest

def reduced (table : Option Bool) : List Line → Bool
  | [] => true
  | .header name :: rest => reduced (some (install name)) rest
  | .field dotted :: rest => table.getD dotted && reduced table rest

theorem same_decision (lines : List Line) (table : Option String) :
    reduced (table.map install) lines = original table lines := by
  induction lines generalizing table with
  | nil => rfl
  | cons line rest ih =>
    cases line with
    | header name => exact ih (some name)
    | field dotted =>
      simp only [reduced, original, ih]
      cases table <;> rfl

-- The two individual field probes distinguish all three reachable states.
theorem distinguish (a b : Option Bool) :
    (∀ dotted, reduced a [.field dotted] = reduced b [.field dotted]) ↔ a = b := by
  cases a with
  | none => cases b with
    | none => simp
    | some y => cases y <;> decide
  | some x => cases b with
    | none => cases x <;> decide
    | some y => cases x <;> cases y <;> decide

end BunfigMutation
