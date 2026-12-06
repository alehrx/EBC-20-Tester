"""Offline checks for "sequence" tests, the free list of phases the page's
protocol builder writes: every kind of phase runs in the order given, the
runner reports each phase so a run can be resumed, a resume skips what was
done, and a bad step is refused before anything touches the tester.
"""
import contextlib
import io
import os
import time

import _paths  # noqa: F401  (adds framework root to sys.path)
from ebc.celllib import CellLibrary
from ebc.device import EBCA20
from ebc.runner import TestDef, run_test, sequence_steps
from fake_tester import SimulatorTransport

CELL = CellLibrary(os.path.join(os.path.dirname(os.path.dirname(
    os.path.abspath(__file__))), "config", "cells")).get("LP604765")


class Rows:
    def __init__(self):
        self.rows = 0
        self.samples = []

    def log(self, m, t, **extra):
        self.rows += 1
        self.samples.append((t, m.voltage, m.signed_current, m.mode))

    def close(self):
        pass


def check(label, cond, detail=""):
    if not cond:
        raise AssertionError("%s %s" % (label, detail))
    print("      %s" % label)


SEQ = {
    "name": "seq", "type": "sequence", "sample_period_s": 1,
    "initial_rest_s": 0, "max_duration_s": 3600, "repeat": 2,
    "steps": [
        {"kind": "rest", "duration_s": 4},
        {"kind": "discharge", "protocol": "crate", "c_rate": 1,
         "v_min": 3.0, "max_duration_s": 6},
        {"kind": "discharge", "protocol": "dst", "c_rate": 1, "v_min": 3.0,
         "max_duration_s": 6,
         "profile": [{"current": -100, "duration_s": 2},
                     {"current": 50, "duration_s": 2}]},
        {"kind": "charge", "protocol": "cc", "c_rate": 0.5, "v_max": 4.2,
         "max_duration_s": 6},
    ],
}


def run(raw, resume_state=None):
    t = SimulatorTransport(capacity_ah=1.9, soc0=0.5, emit_period_s=0.0,
                           time_accel=1.0)
    dev = EBCA20(t, limits=CELL.safety_limits())
    log = Rows()
    states = []
    with contextlib.redirect_stdout(io.StringIO()):
        result = run_test(TestDef(raw), CELL, dev, log,
                          resume_state=resume_state,
                          progress=lambda s: states.append(dict(s)))
    return log, result, states


def runs_every_phase_in_order():
    log, result, states = run(SEQ)
    seen = []
    for s in states:
        key = (s.get("cycle_index"), s.get("phase_index"), s.get("stage"))
        if s.get("stage") not in (None, "main", "between_phases") and \
                (not seen or seen[-1] != key):
            seen.append(key)
    expected = [(c, p, st) for c in (0, 1) for p, st in
                enumerate(["rest", "discharge", "discharge", "charge"])]
    check("each phase of both cycles is reported, in order",
          seen == expected, seen)
    currents = [round(s[2], 2) for s in log.samples]
    check("the C-rate discharge, the profile and its regen step, and the "
          "charge all drive current",
          min(currents) <= -1.8 and max(currents) >= 0.9, sorted(set(currents)))
    check("and the run ends normally", "safety" not in result.reason,
          result.reason)


def resume_skips_done_phases():
    state = {"stage": "rest", "cycle_index": 1, "phase_index": 0,
             "phase_elapsed_s": 2.0, "csv_elapsed_s": 50.0,
             "saved_at_epoch": time.time()}
    log, result, states = run(SEQ, resume_state=state)
    stages = [(s.get("cycle_index"), s.get("phase_index")) for s in states
              if s.get("stage") not in (None, "main", "between_phases")]
    check("a resume in cycle 2 does not repeat cycle 1",
          stages and all(c == 1 for c, _ in stages), stages[:5])
    check("and the logged time continues after the saved CSV time",
          log.samples and log.samples[0][0] >= 50.0, log.samples[:1])


def bad_steps_refused():
    bad = [
        {"steps": []},
        {"steps": [{"kind": "jump"}]},
        {"steps": [{"kind": "rest"}]},
        {"steps": [{"kind": "charge", "protocol": "cv", "c_rate": 1}]},
        {"steps": [{"kind": "discharge", "protocol": "crate"}]},
        {"steps": [{"kind": "discharge", "protocol": "hppc", "c_rate": 1}]},
    ]
    refused = 0
    for raw in bad:
        try:
            sequence_steps(raw)
        except ValueError:
            refused += 1
    check("empty lists, unknown kinds and missing values are refused",
          refused == len(bad), "%d of %d" % (refused, len(bad)))


def main():
    print("    Sequence tests:")
    bad_steps_refused()
    runs_every_phase_in_order()
    resume_skips_done_phases()
    print("    SEQUENCE CHECKS PASSED")


if __name__ == "__main__":
    main()
