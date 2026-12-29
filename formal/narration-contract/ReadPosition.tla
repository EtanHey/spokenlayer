-------------------------- MODULE ReadPosition --------------------------
EXTENDS Integers
CONSTANT Mutant
VARIABLES cursor, report, terminal, second, requested
vars == <<cursor, report, terminal, second, requested>>

\* One delivered second, two measured words. Start after first sample.
\* Exit models only a report that has passed the reducer's terminal guards.
Bound(ms) == IF ms < 0 THEN 0 ELSE IF ms > 1000 THEN 1000 ELSE ms
\* Word zero ends at 510. Word one can share its start, overlap or follow a gap.
Start(i) == IF i = 0 THEN 0 ELSE second
First(ms) == IF ms < 510 THEN 0 ELSE IF ms \in second..999 THEN 1 ELSE 0
At(ms, pick) == [audio |-> ms, word |->
  IF Mutant # "first-match" /\ pick # -1 /\ ms = Start(pick) THEN pick ELSE First(ms)]
Init == /\ second \in {0, 500, 600} /\ requested = -1
        /\ cursor = At(0, requested) /\ report = 0 /\ terminal = FALSE
Seek == /\ ~terminal /\ requested' = -1
        /\ \E ms \in {0, 500, 550, 750, 1000}: cursor' = At(ms, requested')
        /\ UNCHANGED <<report, terminal, second>>
SeekWord == /\ ~terminal /\ requested' \in {0, 1}
            /\ cursor' = At(Start(requested'), requested')
            /\ UNCHANGED <<report, terminal, second>>
Exit == /\ ~terminal /\ terminal' = TRUE
        /\ report' \in {-1, 250, 500, 550, 750, 1000, 1200}
        /\ cursor' = IF Mutant = "old-position" THEN cursor ELSE At(Bound(report'), requested)
        /\ UNCHANGED <<second, requested>>
Spec == Init /\ [][Seek \/ SeekWord \/ Exit]_vars
ExitPosition == terminal =>
  /\ cursor.audio \in 0..1000
  /\ (report < 0 => cursor.audio = 0) /\ (report > 1000 => cursor.audio = 1000)
  /\ (report \in 0..1000 => cursor.audio = report)
  /\ cursor.word = (IF cursor.audio \in second..999 /\
      (cursor.audio >= 510 \/ (requested = 1 /\ cursor.audio = second)) THEN 1 ELSE 0)
WordLanding == ~terminal =>
  IF requested = -1 THEN cursor.word = (IF cursor.audio >= 510 /\ cursor.audio \in second..999 THEN 1 ELSE 0)
  ELSE cursor.audio = Start(requested) /\ cursor.word = requested
=========================================================================
