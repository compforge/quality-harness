"""Numeric display shared by trajectory report sections."""


def format_number(value: float) -> str:
    if isinstance(value, int) or value.is_integer():
        return str(int(value))
    # Below the fixed-point display resolution, keep nonzero costs and rates distinct.
    if abs(value) < 1e-4:
        return str(value)
    return f"{value:.4f}".rstrip("0").rstrip(".")
