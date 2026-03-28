
# Terminology
## Hierarchy of Notes

User: $i$
Vault of the user: $V_i$
Notes in the $V_i$: $n_{i,j}$

# Current Design

There is a vault $V_i$ for each user $i$. This vault is a collection of notes $n_{i,j}$ where $j \in \{1, \dots, k_i\}$
The whole vault is shared by the users $\forall  i \mid i \in \{1. \dots, m\}$

Any sync to vault is shared between all users including all notes $n_{i,j}$ and all metadata.

To sync, a set of users $U \subseteq \{1, \dots, m\}$ must be connected. This connection is called room R.
There can be multiple rooms with full Vault $V_i$ of a user


## Hierarchy of the current ownership
```mermaid
graph TD
    subgraph Users ["$$\text{User Room } U \subseteq \{1, \dots, m\}$$"]
        User["$$\text{User } 1$$"]
        User["$$\text{User } 2$$"]
        User["$$\text{User } i$$"]
    end
    Users --> Vault["$$\text{Vault } V_i$$"]
    Vault --> Note["$$\text{Note } n_{i,j}$$"]
```

<!-- ["$$ \\sum_{i=1}^n i^2 $$"] -->


# New Design

## Hierarchy of the new ownership
A user owns their own vault and vault containing multiple notes.

A room is created with any number of users and a subset of their vaults. Do their subset of vaults need to be synced?

