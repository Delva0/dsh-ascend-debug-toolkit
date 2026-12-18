import os
_g = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "grep"))
_ns = {"__file__": _g, "__name__": "_ascend_better_grep_entry"}
exec(compile(open(_g, "rb").read(), _g, "exec"), _ns)
raise SystemExit(_ns["main"]("fgrep"))
