"""Account status and role (TDD §8, "User Management and Usage Limits"; W4-11).

`status` is `active`, `pending` (signed up under `SIGNUP_MODE=approval`, waiting
for an admin) or `suspended`; only an active user may use the API beyond their
own account. `role` is `user` or `admin`. Every existing user stays usable:
`active` and `user`.

Revision ID: 0012
Revises: 0011
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0012"
down_revision: str | None = "0011"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "users",
        sa.Column("status", sa.Text(), server_default=sa.text("'active'"), nullable=False),
    )
    op.add_column(
        "users",
        sa.Column("role", sa.Text(), server_default=sa.text("'user'"), nullable=False),
    )
    op.create_check_constraint(
        op.f("ck_users_status"), "users", "status IN ('pending', 'active', 'suspended')"
    )
    op.create_check_constraint(op.f("ck_users_role"), "users", "role IN ('user', 'admin')")


def downgrade() -> None:
    op.drop_constraint(op.f("ck_users_role"), "users", type_="check")
    op.drop_constraint(op.f("ck_users_status"), "users", type_="check")
    op.drop_column("users", "role")
    op.drop_column("users", "status")
