//! The local parties of the simulation: three Privacy Guardians, one identity provider and the
//! synthetic people it identifies, all with keys generated on this machine. Every step is
//! concordium_base's own code path for that party (the same functions the wallets, the identity
//! providers and the chain use); only the keys and the people are local.

use std::collections::BTreeMap;

use anyhow::{anyhow, bail, ensure, Context};
use concordium_base::{
    common::types::{KeyIndex, KeyPair, TransactionTime},
    dodis_yampolskiy_prf as prf,
    elgamal::{PublicKey, SecretKey},
    id::{
        account_holder::{create_credential, generate_pio_v1_with_rng},
        chain::verify_cdi,
        constants::{ArCurve, AttributeKind, IpPairing},
        identity_provider::verify_credentials_v1,
        secret_sharing::Threshold,
        types::{
            account_address_from_registration_id, AccCredentialInfo, AccountAddress,
            AnonymityRevocationRecord, ArIdentity, ArInfo, AttributeList, AttributeTag,
            CredentialData, CredentialDeploymentInfo, CredentialHolderInfo, Description,
            GlobalContext, IdCredentials, IdObjectUseData, IdentityObjectV1, IpContext, IpIdentity,
            IpInfo, Policy, SignatureThreshold, SystemAttributeRandomness, YearMonth,
            ATTRIBUTE_NAMES,
        },
    },
    ps_sig,
};
use either::Either;
use rand::{CryptoRng, Rng};

/// A deployed account credential, as the chain stores it.
pub type Credential = CredentialDeploymentInfo<IpPairing, ArCurve, AttributeKind>;

/// The string the local global context (commitment keys, generators) is derived from. Not a
/// chain's genesis: the simulation has no chain.
pub const GLOBAL_CONTEXT_LABEL: &str = "opentab pg-offline LOCAL SIMULATION global context";

/// Expiry of the simulated credential deployments (they are never sent anywhere).
pub const DEPLOYMENT_EXPIRY: TransactionTime = TransactionTime {
    seconds: 4_102_444_800, // 2100-01-01
};

/// How many credentials one identity may create: the linking key enumerates counters
/// `0..=max_accounts`.
pub const MAX_ACCOUNTS: u8 = 25;

/// A Privacy Guardian (an anonymity revoker in concordium_base): an ElGamal key pair on
/// BLS12-381 G1, with the global context's generator.
pub struct Guardian {
    pub info: ArInfo<ArCurve>,
    pub(crate) secret: SecretKey<ArCurve>,
}

impl Guardian {
    pub fn id(&self) -> ArIdentity {
        self.info.ar_identity
    }
}

/// A synthetic person: attribute name (one of concordium_base's `ATTRIBUTE_NAMES`) and value,
/// in the order the transcript shows them.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Person {
    pub attributes: Vec<(&'static str, String)>,
}

impl Person {
    /// Clearly synthetic attributes: no real name, `ZZ` is an ISO 3166 user-assigned code that no
    /// country has.
    pub fn synthetic(tag: &str) -> Person {
        let attributes = vec![
            ("firstName", "SIMULATED".to_owned()),
            ("lastName", format!("PERSON-{tag}")),
            ("countryOfResidence", "ZZ".to_owned()),
            ("idDocType", "0".to_owned()),
            ("idDocNo", format!("SIM-{tag}-0001")),
        ];
        Person { attributes }
    }

    pub fn get(&self, name: &str) -> Option<&str> {
        self.attributes
            .iter()
            .find(|(n, _)| *n == name)
            .map(|(_, v)| v.as_str())
    }

    /// `name=value` pairs, for the transcript.
    pub fn describe(&self) -> String {
        self.attributes
            .iter()
            .map(|(k, v)| format!("{k}={v}"))
            .collect::<Vec<_>>()
            .join(" ")
    }
}

/// What an identity provider keeps after issuing an identity: the person's attributes and the
/// anonymity revocation record (idCredPub, the linking key encrypted in shares to the guardians,
/// maxAccounts, threshold). The docs call it the account holder identity record.
pub struct IdentityRecord {
    pub person: Person,
    pub record: AnonymityRevocationRecord<ArCurve>,
}

/// A person's wallet: the identity object and the secrets credentials are created from.
pub struct Holder {
    pub person: Person,
    use_data: IdObjectUseData<IpPairing, ArCurve>,
    id_object: IdentityObjectV1<IpPairing, ArCurve, AttributeKind>,
    next_counter: u8,
}

impl Holder {
    /// The identity's public holder identifier, `g^idCredSec`: what the guardians' shares
    /// combine to. Exposed for tests that check a disclosure against the truth.
    pub fn id_cred_pub(&self, global: &GlobalContext<ArCurve>) -> ArCurve {
        use concordium_base::curve_arithmetic::Curve;
        global
            .on_chain_commitment_key
            .g
            .mul_by_scalar(&self.use_data.aci.cred_holder_info.id_cred.id_cred_sec)
    }
}

/// A credential and the account it opened.
pub struct Deployed {
    pub counter: u8,
    pub credential: Credential,
    pub address: AccountAddress,
}

/// The identity provider: a Pointcheval-Sanders signing key and its records.
pub struct IdentityProvider {
    pub info: IpInfo<IpPairing>,
    secret: ps_sig::SecretKey<IpPairing>,
    pub records: Vec<IdentityRecord>,
}

impl IdentityProvider {
    /// The provider's search of its records for a public holder identifier (legal scenario 1,
    /// the step after the guardians' shares are combined).
    pub fn find(&self, id_cred_pub: &ArCurve) -> Option<&IdentityRecord> {
        self.records
            .iter()
            .find(|r| &r.record.id_cred_pub == id_cred_pub)
    }
}

/// Everything local: the global context, the guardians and the identity provider.
pub struct World {
    pub global: GlobalContext<ArCurve>,
    pub guardians: Vec<Guardian>,
    pub ar_infos: BTreeMap<ArIdentity, ArInfo<ArCurve>>,
    pub idp: IdentityProvider,
}

fn ar_identity(n: u32) -> anyhow::Result<ArIdentity> {
    ArIdentity::try_from(n).map_err(|_| anyhow!("a guardian identity must be at least 1"))
}

impl World {
    /// Creates `guardians` Privacy Guardians (identities 1..=guardians) and identity provider 0.
    pub fn new<R: Rng + CryptoRng>(guardians: u8, rng: &mut R) -> anyhow::Result<World> {
        ensure!(guardians >= 1, "at least one guardian");
        let global = GlobalContext::<ArCurve>::generate(GLOBAL_CONTEXT_LABEL.to_owned());
        let mut list = Vec::with_capacity(guardians.into());
        for n in 1..=u32::from(guardians) {
            // Concordium's guardians encrypt with the global context's generator g.
            let secret = SecretKey::generate(global.elgamal_generator(), rng);
            let info = ArInfo {
                ar_identity: ar_identity(n)?,
                ar_description: Description {
                    name: format!("PG-{n} (LOCAL SIMULATION)"),
                    url: "https://example.invalid/".to_owned(),
                    description: "Privacy Guardian simulated on this machine".to_owned(),
                },
                ar_public_key: PublicKey::from(&secret),
            };
            list.push(Guardian { info, secret });
        }
        let ar_infos = list.iter().map(|g| (g.id(), g.info.clone())).collect();

        // Room for the attribute list, the guardians and the fixed fields the provider signs.
        let ps_len = 5 + usize::from(guardians) + ATTRIBUTE_NAMES.len();
        let secret = ps_sig::SecretKey::<IpPairing>::generate(ps_len, rng);
        let info = IpInfo {
            ip_identity: IpIdentity(0),
            ip_description: Description {
                name: "IP-0 (LOCAL SIMULATION)".to_owned(),
                url: "https://example.invalid/".to_owned(),
                description: "Identity provider simulated on this machine".to_owned(),
            },
            ip_verify_key: ps_sig::PublicKey::from(&secret),
            // Signs initial accounts only, which the simulation does not create.
            ip_cdi_verify_key: ed25519_dalek::SigningKey::generate(rng).verifying_key(),
        };
        Ok(World {
            global,
            guardians: list,
            ar_infos,
            idp: IdentityProvider {
                info,
                secret,
                records: Vec::new(),
            },
        })
    }

    pub fn guardian(&self, id: u32) -> anyhow::Result<&Guardian> {
        let id = ar_identity(id)?;
        self.guardians
            .iter()
            .find(|g| g.id() == id)
            .ok_or_else(|| anyhow!("no guardian {id}"))
    }

    fn context(&self) -> IpContext<'_, IpPairing, ArCurve> {
        IpContext::new(&self.idp.info, &self.ar_infos, &self.global)
    }

    /// Identity issuance (version 1, as current wallets do it): the person's wallet makes a
    /// pre-identity object that shares idCredPub's secret and the linking key (PRF key) among all
    /// guardians with `threshold`; the provider checks its proofs, signs the attribute list and
    /// keeps the identity record.
    pub fn issue_identity<R: Rng + CryptoRng>(
        &mut self,
        person: Person,
        threshold: u8,
        rng: &mut R,
    ) -> anyhow::Result<Holder> {
        let threshold = Threshold::try_new(threshold).map_err(|e| anyhow!("{e}"))?;
        ensure!(
            usize::from(threshold) <= self.guardians.len(),
            "threshold above the number of guardians"
        );
        let use_data = IdObjectUseData {
            aci: AccCredentialInfo {
                cred_holder_info: CredentialHolderInfo {
                    id_cred: IdCredentials::generate(rng),
                },
                prf_key: prf::SecretKey::generate(rng),
            },
            randomness: ps_sig::SigRetrievalRandomness::generate_non_zero(rng),
        };
        let (pio, _) = generate_pio_v1_with_rng(&self.context(), threshold, &use_data, rng)
            .ok_or_else(|| anyhow!("the wallet could not build the pre-identity object"))?;

        let alist = attribute_list(&person)?;
        let signature = verify_credentials_v1(&pio, self.context(), &alist, &self.idp.secret)
            .map_err(|reason| anyhow!("the identity provider refused the request: {reason}"))?;

        let record = AnonymityRevocationRecord {
            id_cred_pub: pio.id_cred_pub,
            ar_data: pio.ip_ar_data.clone(),
            max_accounts: alist.max_accounts,
            threshold: pio.choice_ar_parameters.threshold,
        };
        self.idp.records.push(IdentityRecord {
            person: person.clone(),
            record,
        });
        Ok(Holder {
            person,
            use_data,
            id_object: IdentityObjectV1 {
                pre_identity_object: pio,
                alist,
                signature,
            },
            next_counter: 0,
        })
    }

    /// Creates the holder's next account credential (no attribute revealed) and runs the chain's
    /// own check on it (`verify_cdi`), as a node does before the account exists.
    pub fn deploy_credential<R: Rng + CryptoRng>(
        &self,
        holder: &mut Holder,
        rng: &mut R,
    ) -> anyhow::Result<Deployed> {
        let counter = holder.next_counter;
        ensure!(
            counter <= MAX_ACCOUNTS,
            "the identity has no credential left"
        );
        let alist = &holder.id_object.alist;
        let policy: Policy<ArCurve, AttributeKind> = Policy {
            valid_to: alist.valid_to,
            created_at: alist.created_at,
            policy_vec: BTreeMap::new(),
            _phantom: Default::default(),
        };
        let keys = CredentialData {
            keys: BTreeMap::from([(KeyIndex(0), KeyPair::generate(rng))]),
            threshold: SignatureThreshold::ONE,
        };
        let expiry = Either::Left(DEPLOYMENT_EXPIRY);
        // concordium_base draws this credential's proof and encryption randomness from the OS,
        // so its ciphertexts differ on every run; its credId does not.
        let (credential, _) = create_credential(
            self.context(),
            &holder.id_object,
            &holder.use_data,
            counter,
            policy,
            &keys,
            &SystemAttributeRandomness {},
            &expiry,
        )
        .context("the wallet could not create the credential")?;
        if let Err(reason) = verify_cdi(
            &self.global,
            &self.idp.info,
            &self.ar_infos,
            &credential,
            &expiry,
        ) {
            bail!("the chain's credential check refused it: {reason:?}");
        }
        holder.next_counter += 1;
        let address = account_address_from_registration_id(&credential.values.cred_id);
        Ok(Deployed {
            counter,
            credential,
            address,
        })
    }
}

type Scalar = <ArCurve as concordium_base::curve_arithmetic::Curve>::Scalar;

fn attribute_list(person: &Person) -> anyhow::Result<AttributeList<Scalar, AttributeKind>> {
    let mut alist = BTreeMap::new();
    for (name, value) in &person.attributes {
        let tag = ATTRIBUTE_NAMES
            .iter()
            .position(|n| n == name)
            .ok_or_else(|| anyhow!("unknown attribute {name}"))?;
        let tag = AttributeTag::from(u8::try_from(tag)?);
        let value = AttributeKind::try_new(value.clone())
            .map_err(|_| anyhow!("{name} is longer than 31 bytes"))?;
        ensure!(alist.insert(tag, value).is_none(), "attribute {name} twice");
    }
    Ok(AttributeList {
        created_at: YearMonth::new(2026, 11).ok_or_else(|| anyhow!("bad month"))?,
        valid_to: YearMonth::new(2031, 11).ok_or_else(|| anyhow!("bad month"))?,
        max_accounts: MAX_ACCOUNTS,
        alist,
        _phantom: Default::default(),
    })
}
