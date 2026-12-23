"""Plans and usage counters (TDD §8, "Plans and limits", "Counting usage"; W4-11).

`plans` holds the limits; a NULL limit means none. `users.plan` names the
user's plan (`standard` unless an admin moves them), so renaming a plan
follows through and a plan in use cannot be deleted. `usage_counters` holds
what each user used per metric and period: `claims` and `papers` per calendar
month (`YYYY-MM`, UTC), `lookups` per day (`YYYY-MM-DD`).

Revision ID: 0013
Revises: 0012
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0013"
down_revision: str | None = "0012"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

LIMITS = (
    "claims_per_month",
    "papers_per_month",
    "max_projects",
    "max_papers_per_project",
    "lookups_per_day",
)


def upgrade() -> None:
    op.create_table(
        "plans",
        sa.Column("name", sa.Text(), nullable=False),
        *(sa.Column(limit, sa.Integer(), nullable=True) for limit in LIMITS),
        sa.Column("concurrent_audits", sa.Integer(), server_default=sa.text("1"), nullable=False),
        sa.Column("id", sa.UUID(), server_default=sa.text("uuidv7()"), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.CheckConstraint(
            " AND ".join(f"({limit} IS NULL OR {limit} >= 0)" for limit in LIMITS),
            name=op.f("ck_plans_limits"),
        ),
        sa.CheckConstraint("concurrent_audits >= 1", name=op.f("ck_plans_concurrent_audits")),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_plans")),
        sa.UniqueConstraint("name", name=op.f("uq_plans_name")),
    )
    # The starting limits; admins change them with `python -m app.auth.admin plan`.
    op.execute(
        "INSERT INTO plans (name, claims_per_month, papers_per_month, max_projects,"
        " max_papers_per_project, lookups_per_day, concurrent_audits) VALUES"
        " ('standard', 500, 200, 10, 300, 1000, 1),"
        " ('unlimited', NULL, NULL, NULL, NULL, NULL, 3)"
    )
    op.add_column(
        "users",
        sa.Column("plan", sa.Text(), server_default=sa.text("'standard'"), nullable=False),
    )
    op.create_foreign_key(
        op.f("fk_users_plan_plans"), "users", "plans", ["plan"], ["name"], onupdate="CASCADE"
    )
    op.create_table(
        "usage_counters",
        sa.Column("user_id", sa.UUID(), nullable=False),
        sa.Column("metric", sa.Text(), nullable=False),
        sa.Column("period", sa.Text(), nullable=False),
        sa.Column("used", sa.Integer(), server_default=sa.text("0"), nullable=False),
        sa.Column("id", sa.UUID(), server_default=sa.text("uuidv7()"), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.CheckConstraint(
            "metric IN ('claims', 'papers', 'lookups')", name=op.f("ck_usage_counters_metric")
        ),
        sa.CheckConstraint("used >= 0", name=op.f("ck_usage_counters_used")),
        sa.ForeignKeyConstraint(
            ["user_id"],
            ["users.id"],
            name=op.f("fk_usage_counters_user_id_users"),
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_usage_counters")),
        sa.UniqueConstraint("user_id", "metric", "period", name=op.f("uq_usage_counters_user_id")),
    )


def downgrade() -> None:
    op.drop_table("usage_counters")
    op.drop_constraint(op.f("fk_users_plan_plans"), "users", type_="foreignkey")
    op.drop_column("users", "plan")
    op.drop_table("plans")
