"""Supervisor access: projects shared by email, and comments on findings (W4-01;
TDD §8, "Supervisor access").

`project_shares` gives the holder of an email address read access to a project;
`finding_comments` holds notes on a run's claims by the owner or a supervisor.

Revision ID: 0017
Revises: 0016
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0017"
down_revision: str | None = "0016"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _id_and_created_at() -> list[sa.Column[object]]:
    return [
        sa.Column("id", sa.UUID(), server_default=sa.text("uuidv7()"), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.text("now()"),
            nullable=False,
        ),
    ]


def upgrade() -> None:
    op.create_table(
        "project_shares",
        sa.Column("project_id", sa.UUID(), nullable=False),
        sa.Column("email", sa.Text(), nullable=False),
        *_id_and_created_at(),
        sa.ForeignKeyConstraint(
            ["project_id"],
            ["projects.id"],
            name=op.f("fk_project_shares_project_id_projects"),
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_project_shares")),
        sa.UniqueConstraint("project_id", "email", name=op.f("uq_project_shares_project_id")),
    )
    op.create_index(op.f("ix_project_shares_email"), "project_shares", ["email"])
    op.create_table(
        "finding_comments",
        sa.Column("claim_audit_id", sa.UUID(), nullable=False),
        sa.Column("author_id", sa.UUID(), nullable=False),
        sa.Column("body", sa.Text(), nullable=False),
        *_id_and_created_at(),
        sa.CheckConstraint(
            "char_length(body) BETWEEN 1 AND 4000", name=op.f("ck_finding_comments_body_length")
        ),
        sa.ForeignKeyConstraint(
            ["claim_audit_id"],
            ["claim_audits.id"],
            name=op.f("fk_finding_comments_claim_audit_id_claim_audits"),
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["author_id"],
            ["users.id"],
            name=op.f("fk_finding_comments_author_id_users"),
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_finding_comments")),
    )
    op.create_index(
        op.f("ix_finding_comments_claim_audit_id"), "finding_comments", ["claim_audit_id"]
    )


def downgrade() -> None:
    op.drop_index(op.f("ix_finding_comments_claim_audit_id"), table_name="finding_comments")
    op.drop_table("finding_comments")
    op.drop_index(op.f("ix_project_shares_email"), table_name="project_shares")
    op.drop_table("project_shares")
