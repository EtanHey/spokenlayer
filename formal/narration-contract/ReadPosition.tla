-------------------------- MODULE ReadPosition --------------------------
EXTENDS Integers
CONSTANT Mutant
VARIABLES cursor, report, terminal
vars == <<cursor, report, terminal>>

\* One delivered second, two measured words. Start after first sample.
\* Exit models only a report that has passed the reducer's terminal guards.
Bound(ms) == IF ms < 0 THEN 0 ELSE IF ms > 1000 THEN 1000 ELSE ms
At(ms) == [audio |-> ms, word |-> IF ms \in 500..999 THEN 1 ELSE 0]
Init == /\ cursor = At(0) /\ report = 0 /\ terminal = FALSE
Seek == /\ ~terminal /\ cursor' = At(750) /\ UNCHANGED <<report, terminal>>
Exit == /\ ~terminal /\ terminal' = TRUE
        /\ report' \in {-1, 250, 750, 1000, 1200}
        /\ cursor' = IF Mutant = "old-position" THEN cursor ELSE At(Bound(report'))
Spec == Init /\ [][Seek \/ Exit]_vars
ExitPosition == terminal =>
  /\ cursor.audio = Bound(report)
  /\ cursor.word = (IF report >= 500 /\ report < 1000 THEN 1 ELSE 0)
=========================================================================
