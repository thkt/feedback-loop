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
