"""Whole-thesis audits (W4-01).

`thesis_audits` groups the runs of one thesis audited at once: one `audit_runs`
row per file its main file includes, linked by `audit_runs.thesis_audit_id`.

Revision ID: 0015
Revises: 0014
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0015"
down_revision: str | None = "0014"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "thesis_audits",
        sa.Column("project_id", sa.UUID(), nullable=False),
        sa.Column("triggered_by", sa.UUID(), nullable=False),
        sa.Column("main_path", sa.Text(), nullable=False),
        sa.Column("bib_path", sa.Text(), nullable=True),
        sa.Column(
            "missing_files",
            postgresql.JSONB(astext_type=sa.Text()),
            server_default=sa.text("'[]'::jsonb"),
            nullable=False,
        ),
        sa.Column("id", sa.UUID(), server_default=sa.text("uuidv7()"), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
        sa.ForeignKeyConstraint(
            ["project_id"],
            ["projects.id"],
            name=op.f("fk_thesis_audits_project_id_projects"),
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["triggered_by"], ["users.id"], name=op.f("fk_thesis_audits_triggered_by_users")
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_thesis_audits")),
    )
    op.create_index(
        op.f("ix_thesis_audits_project_id"), "thesis_audits", ["project_id"], unique=False
    )
    op.add_column("audit_runs", sa.Column("thesis_audit_id", sa.UUID(), nullable=True))
    op.create_index(
        op.f("ix_audit_runs_thesis_audit_id"), "audit_runs", ["thesis_audit_id"], unique=False
    )
    op.create_foreign_key(
        op.f("fk_audit_runs_thesis_audit_id_thesis_audits"),
        "audit_runs",
        "thesis_audits",
        ["thesis_audit_id"],
        ["id"],
        ondelete="CASCADE",
    )


def downgrade() -> None:
    op.drop_constraint(
        op.f("fk_audit_runs_thesis_audit_id_thesis_audits"), "audit_runs", type_="foreignkey"
    )
    op.drop_index(op.f("ix_audit_runs_thesis_audit_id"), table_name="audit_runs")
    op.drop_column("audit_runs", "thesis_audit_id")
    op.drop_index(op.f("ix_thesis_audits_project_id"), table_name="thesis_audits")
    op.drop_table("thesis_audits")
